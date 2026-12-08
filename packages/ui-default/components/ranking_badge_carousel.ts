const bindings = new WeakMap<HTMLElement, () => void>();
const selector = '[data-ranking-badge-strip]';

function strips(root: ParentNode) {
  return root instanceof HTMLElement && root.matches(selector)
    ? [root] : [...root.querySelectorAll<HTMLElement>(selector)];
}

function bindStrip(strip: HTMLElement) {
  if (bindings.has(strip)) return;
  const list = strip.querySelector<HTMLElement>('[data-ranking-badge-list]');
  if (!list?.childElementCount) return;
  let copy: HTMLElement | null = null;

  const measure = () => {
    const width = list.getBoundingClientRect().width;
    if (!strip.clientWidth || width <= strip.clientWidth + 0.5) {
      copy?.remove();
      copy = null;
      strip.removeAttribute('data-ranking-badge-overflow');
      strip.style.removeProperty('--ranking-badge-period');
      return;
    }
    if (!copy) {
      copy = list.cloneNode(true) as HTMLElement;
      copy.removeAttribute('data-ranking-badge-list');
      copy.setAttribute('data-ranking-badge-copy', '');
      copy.setAttribute('aria-hidden', 'true');
      for (const link of copy.querySelectorAll('a')) link.tabIndex = -1;
      // The icon loader will add its own shimmer as soon as the copy is ready.
      copy.querySelectorAll('[data-badge-icon-shine]').forEach((image) => image.remove());
      strip.insertBefore(copy, list);
    }
    const gap = parseFloat(getComputedStyle(strip).columnGap) || 0;
    strip.style.setProperty('--ranking-badge-period', `${(width + gap) / 30}s`);
    strip.setAttribute('data-ranking-badge-overflow', '');
  };

  // Both the column and the original list can change width (including after an icon decodes).
  const observer = new ResizeObserver(measure);
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const resumeLoop = () => requestAnimationFrame(() => {
    if (!reducedMotion.matches && !strip.querySelector(':focus-visible')) strip.scrollLeft = 0;
  });
  const revealFocusedBadge = (event: FocusEvent) => {
    const link = event.target;
    if (!(link instanceof HTMLElement) || !list.contains(link)) return;
    requestAnimationFrame(() => {
      if (link !== document.activeElement || getComputedStyle(strip).overflowX !== 'auto') return;
      const bounds = strip.getBoundingClientRect();
      const badge = link.getBoundingClientRect();
      if (badge.right > bounds.right) strip.scrollLeft += badge.right - bounds.right;
      else if (badge.left < bounds.left) strip.scrollLeft -= bounds.left - badge.left;
    });
  };
  strip.addEventListener('focusin', revealFocusedBadge);
  strip.addEventListener('focusout', resumeLoop);
  reducedMotion.addEventListener('change', resumeLoop);
  observer.observe(strip);
  observer.observe(list);
  measure();
  bindings.set(strip, () => {
    observer.disconnect();
    strip.removeEventListener('focusin', revealFocusedBadge);
    strip.removeEventListener('focusout', resumeLoop);
    reducedMotion.removeEventListener('change', resumeLoop);
    copy?.remove();
    strip.removeAttribute('data-ranking-badge-overflow');
    strip.style.removeProperty('--ranking-badge-period');
    bindings.delete(strip);
  });
}

export function disposeRankingBadgeCarousels(root: ParentNode) {
  for (const strip of strips(root)) bindings.get(strip)?.();
}

export function bindRankingBadgeCarousels(root: ParentNode = document) {
  const rows = strips(root);
  rows.forEach(bindStrip);
  return () => rows.forEach((strip) => bindings.get(strip)?.());
}
