import { drawGoldAvatarBorder, GOLD_AVATAR_PADDING as padding } from './avatar_gold_drawing';
import type { GoldAvatarOptions } from './avatar_gold_drawing';

function avatarBorderRadii(style: CSSStyleDeclaration, width: number, height: number) {
  const length = (value: string, size: number) => Math.max(0, (Number.parseFloat(value) || 0)
    * (value.endsWith('%') ? size / 100 : 1));
  const radii = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius]
    .map((value) => {
      const [x, y = x] = value.split(/\s+/);
      const rx = length(x, width);
      const ry = length(y, height);
      return rx && ry ? { x: rx, y: ry } : { x: 0, y: 0 };
    });
  // CSS scales all corner radii together when adjacent corners exceed an edge.
  const scale = Math.min(1, width / (radii[0].x + radii[1].x || 1), width / (radii[3].x + radii[2].x || 1),
    height / (radii[0].y + radii[3].y || 1), height / (radii[1].y + radii[2].y || 1));
  return radii.map(({ x, y }) => ({ x: x * scale, y: y * scale })) as GoldAvatarOptions['radii'];
}

function borderBoxLength(size: string, fallback: number, extras: string[]) {
  const value = parseFloat(size);
  return Number.isFinite(value) ? value + extras.reduce((sum, extra) => sum + (parseFloat(extra) || 0), 0) : fallback;
}

interface Rim {
  image: HTMLImageElement;
  target: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  geometry: string;
  time?: number;
}

// Keeping the transparent rim beside its portrait lets the browser scroll
// and clip them together, even between animation frames.
export function createAvatarRims() {
  const rims = new Map<HTMLImageElement, Rim>();
  const visible = new Set<HTMLImageElement>();
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let frame = 0;
  let idle: ReturnType<typeof setTimeout>;
  let last = -Infinity;

  function paintRim(rim: Rim, time: number) {
    const { image, target, canvas, ctx } = rim;
    const style = getComputedStyle(target);
    const imageStyle = target === image ? style : getComputedStyle(image);
    canvas.style.visibility = target.offsetWidth < 8 || target.offsetHeight < 8 || imageStyle.visibility !== 'visible'
      || (target !== image && imageStyle.display === 'none') || target.matches('.dqd-avatar:focus-visible')
      ? 'hidden' : 'visible';
    if (canvas.style.visibility === 'hidden') return;
    canvas.style.opacity = target === image ? style.opacity : String(Number(style.opacity) * Number(imageStyle.opacity));
    const contentBox = style.boxSizing !== 'border-box';
    const width = borderBoxLength(style.width, target.offsetWidth,
      contentBox ? [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth] : []);
    const height = borderBoxLength(style.height, target.offsetHeight,
      contentBox ? [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth] : []);
    const cssWidth = width + 2 * padding;
    const cssHeight = height + 2 * padding;
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;
    if (!canvas.style.left || style.transform !== 'none') canvas.style.left = `${target.offsetLeft - padding}px`;
    if (!canvas.style.top || style.transform !== 'none') canvas.style.top = `${target.offsetTop - padding}px`;
    const [ox, oy, oz] = style.transformOrigin.split(' ');
    canvas.style.transform = style.transform;
    if (style.transform !== 'none') canvas.style.transformOrigin = `${parseFloat(ox) + padding}px ${parseFloat(oy) + padding}px ${oz || '0px'}`;
    else {
      // offsetLeft/Top round to whole CSS pixels. Correct only the local
      // position so fractional margins, scaled ancestors and scroll stay aligned.
      const portrait = target.getBoundingClientRect();
      const frameBox = canvas.getBoundingClientRect();
      const dx = (portrait.left + portrait.right - frameBox.left - frameBox.right) / 2;
      const dy = (portrait.top + portrait.bottom - frameBox.top - frameBox.bottom) / 2;
      if (Math.abs(dx) >= 1 / 64 && frameBox.width) canvas.style.left = `${parseFloat(canvas.style.left) + dx * cssWidth / frameBox.width}px`;
      if (Math.abs(dy) >= 1 / 64 && frameBox.height) canvas.style.top = `${parseFloat(canvas.style.top) + dy * cssHeight / frameBox.height}px`;
    }

    const dpr = Math.min(devicePixelRatio || 1, 2);
    const radii = avatarBorderRadii(style, width, height);
    const key = [width, height, dpr, ...radii.flatMap(r => [r.x, r.y])].join(',');
    if (rim.geometry === key && rim.time === time) return;
    if (rim.geometry !== key) {
      rim.geometry = key;
      canvas.width = Math.ceil((width + padding * 2) * dpr);
      canvas.height = Math.ceil((height + padding * 2) * dpr);
    }
    rim.time = time;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, padding * dpr, padding * dpr);
    drawGoldAvatarBorder(ctx, time, { width, height, radii });
  }

  function tick(now: number) {
    frame = 0;
    if (document.hidden || !visible.size) return;
    if (now - last >= 32 || motion.matches) {
      last = now;
      for (const image of visible) paintRim(rims.get(image)!, motion.matches ? 2.8 : now / 1000);
    }
    if (motion.matches) idle = setTimeout(wake, 250);
    else frame = requestAnimationFrame(tick);
  }

  function wake() {
    clearTimeout(idle);
    if (!frame && visible.size && !document.hidden) frame = requestAnimationFrame(tick);
  }

  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const image = entry.target as HTMLImageElement;
      if (entry.isIntersecting && rims.has(image)) visible.add(image);
      else {
        visible.delete(image);
        const rim = rims.get(image);
        if (rim) rim.canvas.style.visibility = 'hidden';
      }
    }
    wake();
  });
  motion.addEventListener('change', wake);
  document.addEventListener('visibilitychange', wake);

  function remove(image: HTMLImageElement) {
    const rim = rims.get(image);
    if (!rim) return;
    observer.unobserve(image);
    visible.delete(image);
    const parent = rim.canvas.parentElement;
    rim.canvas.remove();
    if (!parent?.querySelector(':scope > canvas[data-avatar-gold-rim]')) parent?.removeAttribute('data-avatar-gold-parent');
    rims.delete(image);
    image.removeAttribute('data-avatar-gold-active');
  }

  function update(image: HTMLImageElement, eligible: boolean) {
    // These controls clip their inner image to a circle. Paint beside the
    // control so the rim follows its outside edge and remains inside its row.
    const parent = image.parentElement;
    const target = parent?.matches('.honor-wall__avatar, .dqd-avatar') ? parent : image;
    const anchor = parent?.matches('picture') ? parent : target;
    const host = anchor.parentElement;
    const previous = rims.get(image);
    if (previous && (!eligible || previous.target !== target || previous.canvas.parentElement !== host)) remove(image);
    if (!eligible || !host || rims.has(image)) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.setAttribute('data-avatar-gold-rim', '');
    canvas.setAttribute('aria-hidden', 'true');
    if (getComputedStyle(host).position === 'static') host.setAttribute('data-avatar-gold-parent', '');
    anchor.after(canvas);
    rims.set(image, { image, target, canvas, ctx, geometry: '' });
    image.setAttribute('data-avatar-gold-active', '');
    observer.observe(image);
  }

  return {
    update, remove,
    dispose() {
      observer.disconnect();
      motion.removeEventListener('change', wake);
      document.removeEventListener('visibilitychange', wake);
      cancelAnimationFrame(frame);
      clearTimeout(idle);
      for (const image of rims.keys()) remove(image);
    },
  };
}
