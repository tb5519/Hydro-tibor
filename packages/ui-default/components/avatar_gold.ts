interface AvatarEligibility {
  uid: number;
  badgeCount: number;
  // Keep the existing server eligibility identifier compatible with already-open pages.
  effect: 'electric-arc' | null;
}

const SELECTOR = 'img[data-badge-avatar-uid], img[src*="#badge-avatar-uid="]';
const CACHE_MS = 60_000;

const ACTIVE = 'data-avatar-gold-active';

export function avatarEffectUid(image: HTMLImageElement): number | null {
  const raw = image.dataset.badgeAvatarUid || image.getAttribute('src')?.match(/#badge-avatar-uid=(\d+)$/)?.[1];
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const uid = Number(raw);
  return Number.isSafeInteger(uid) ? uid : null;
}

export function installAvatarGoldEffects(endpoint: string) {
  const avatars = new Map<HTMLImageElement, number>();
  const cache = new Map<number, { eligible: boolean; until: number }>();
  const pending = new Set<number>();
  const requests = new Set<AbortController>();
  let destroyed = false;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;

  function updateImage(image: HTMLImageElement) {
    const uid = avatars.get(image);
    const eligible = uid !== undefined && uid === avatarEffectUid(image) && cache.get(uid)?.eligible;
    image.toggleAttribute(ACTIVE, !!eligible && image.complete && image.naturalWidth > 0);
  }

  async function refreshEligibility() {
    if (destroyed || document.hidden) return;
    const now = Date.now();
    const ids = [...new Set(avatars.values())].filter((uid) => !pending.has(uid) && (cache.get(uid)?.until || 0) <= now);
    ids.forEach((uid) => pending.add(uid));
    for (let start = 0; start < ids.length; start += 100) {
      if (destroyed) break;
      const batch = ids.slice(start, start + 100);
      const abort = new AbortController();
      requests.add(abort);
      const timeout = setTimeout(() => abort.abort(), 8000);
      try {
        const url = new URL(endpoint, window.location.href);
        url.searchParams.set('uids', batch.join(','));
        const response = await fetch(url.toString(), {
          credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: abort.signal,
        });
        if (!response.ok) throw new Error('Avatar decoration is unavailable');
        const result = await response.json();
        if (!Array.isArray(result.users)) throw new Error('Invalid avatar decoration response');
        if (destroyed) return;
        const rows = new Map<number, AvatarEligibility>(result.users.map((row: AvatarEligibility) => [row.uid, row]));
        for (const uid of batch) {
          const row = rows.get(uid);
          cache.set(uid, {
            eligible: row?.effect === 'electric-arc' && Number.isSafeInteger(row.badgeCount) && row.badgeCount >= 5,
            until: Date.now() + CACHE_MS,
          });
        }
      } catch {
        // A decoration failure must never delay page controls or show an error to the learner.
        for (const uid of batch) cache.set(uid, { eligible: false, until: Date.now() + 15_000 });
      } finally {
        clearTimeout(timeout);
        requests.delete(abort);
        batch.forEach((uid) => pending.delete(uid));
      }
    }
    if (!destroyed) avatars.forEach((_, image) => updateImage(image));
  }

  function scan() {
    scanTimer = undefined;
    if (destroyed) return;
    const previous = new Set(avatars.keys());
    avatars.clear();
    for (const image of document.querySelectorAll<HTMLImageElement>(SELECTOR)) {
      const uid = avatarEffectUid(image);
      if (uid === null) continue;
      avatars.set(image, uid);
      previous.delete(image);
      updateImage(image);
    }
    for (const image of previous) image.removeAttribute(ACTIVE);
    void refreshEligibility();
  }

  function scheduleScan() {
    if (scanTimer === undefined) scanTimer = setTimeout(scan, 60);
  }

  const hasAvatar = (node: Node) => node instanceof Element && (node.matches(SELECTOR) || !!node.querySelector(SELECTOR));
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        const image = record.target;
        if (image instanceof HTMLImageElement && (image.matches(SELECTOR) || avatars.has(image))) {
          updateImage(image);
          scheduleScan();
        }
      } else if ([...record.addedNodes, ...record.removedNodes].some(hasAvatar)) scheduleScan();
    }
  });
  observer.observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['data-badge-avatar-uid', 'src'],
  });

  function imageSettled(event: Event) {
    if (event.target instanceof HTMLImageElement && avatars.has(event.target)) updateImage(event.target);
  }

  document.addEventListener('load', imageSettled, true);
  document.addEventListener('error', imageSettled, true);
  document.addEventListener('visibilitychange', refreshEligibility);
  const refreshTimer = setInterval(refreshEligibility, 15_000);
  scan();
  return () => {
    destroyed = true;
    clearTimeout(scanTimer);
    clearInterval(refreshTimer);
    requests.forEach((request) => request.abort());
    observer.disconnect();
    document.removeEventListener('load', imageSettled, true);
    document.removeEventListener('error', imageSettled, true);
    document.removeEventListener('visibilitychange', refreshEligibility);
    for (const image of avatars.keys()) image.removeAttribute(ACTIVE);
    avatars.clear();
  };
}
