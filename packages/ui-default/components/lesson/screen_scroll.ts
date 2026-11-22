// A vertical copy reuses an already published screen. The sampled vote only
// proposes an offset; every remaining pixel is checked against the source.
interface Area { x: number; y: number; w: number; h: number }
interface ScreenChange extends Area { scroll?: Area & { dy: number }; extras?: Area[] }

function scrollOffset(previous: Uint32Array, current: Uint32Array, width: number, area: Area) {
  const points: number[] = [];
  for (let y = area.y + 2; y < area.y + area.h - 2; y += 9) {
    for (let x = area.x + 1 + y % 13; x + 1 < area.x + area.w; x += 17) {
      const i = y * width + x, a = current[i];
      if (a !== previous[i] && (a !== current[i+1] || a !== current[i-1] || a !== current[i+width])) points.push(i);
    }
  }
  if (points.length < 6) return 0;
  function vote(radius: number) {
    const votes = new Uint16Array(2 * radius + 1);
    let best = 0, count = 0;
    for (const i of points) {
      const y = Math.floor(i / width);
      const lo = Math.max(-radius, y - (area.y + area.h - 2));
      const hi = Math.min(radius, y - area.y);
      for (let dy = lo, src = i - lo * width; dy <= hi; dy++, src -= width) {
        if (previous[src] !== current[i] || previous[src+1] !== current[i+1] || previous[src+width] !== current[i+width]
          || previous[src-1] !== current[i-1]) continue;
        const n = ++votes[dy+radius];
        if (n > count || (n === count && Math.abs(dy) < Math.abs(best))) { best = dy; count = n; }
      }
    }
    return { best, count };
  }
  const max = Math.min(900, Math.floor(area.h * .87));
  // Adjacent frames usually move only a few rows. Check the extended
  // catch-up range only when a short translation lacks a strong consensus.
  const small = vote(Math.min(max, 32));
  if (small.count >= Math.max(6, points.length * .88)) return small.best;
  const { best, count } = max > 32 ? vote(max) : small;
  return count >= Math.max(6, points.length * .48 * (1 - Math.abs(best) / area.h)) ? best : 0;
}

export function findScreenChange(previous: Uint32Array, current: Uint32Array, width: number, height: number): ScreenChange | undefined {
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0, row = 0; y < height; y++, row += width) {
    let x = 0;
    while (x < width && previous[row+x] === current[row+x]) x++;
    if (x === width) continue;
    left = Math.min(left, x); top = Math.min(top, y); bottom = y;
    x = width - 1;
    while (previous[row+x] === current[row+x]) x--;
    right = Math.max(right, x);
  }
  if (right < left) return;
  const area = { x: left, y: top, w: right-left+1, h: bottom-top+1 };
  if (area.h < 50 || area.w * area.h < width * height / 12) return area;
  const dy = scrollOffset(previous, current, width, area);
  if (!dy) return area;

  // Copy inside the same rectangle. Newly exposed rows cannot be obtained
  // from the old image. A moving caret or fixed toolbar can independently
  // differ from the translated pixels and is sent as a second region.
  const edge = Math.abs(dy);
  const exposed = { x: left, y: dy > 0 ? top : bottom-edge+1, w: area.w, h: edge };
  const extras: Area[] = [];
  const start = dy > 0 ? top + edge : top;
  const end = dy < 0 ? bottom - edge : bottom;
  for (let y = start; y <= end; y++) {
    const row = y * width, past = (y-dy) * width;
    let x = left;
    while (x <= right && current[row+x] === previous[past+x]) x++;
    if (x > right) continue;
    const xl = x;
    x = right;
    while (current[row+x] === previous[past+x]) x--;
    const last = extras[extras.length - 1];
    if (last && y - (last.y + last.h) < 3) {
      const x0 = Math.min(xl, last.x), x1 = Math.max(x, last.x + last.w - 1);
      const wide = x1 - x0 + 1, tall = y - last.y + 1;
      if (wide * tall <= 1.4 * (last.w * last.h + x-xl+1)) {
        last.x = x0; last.w = wide; last.h = tall;
        continue;
      }
    }
    extras.push({ x: xl, y, w: x-xl+1, h: 1 });
  }
  // Adjacent bands stay disjoint vertically. Merge the cheapest pair if a
  // complex page produces too many independent repair regions for the wire.
  while (extras.length > 16) {
    let best = 0, cheapest = Infinity;
    for (let i = 1; i < extras.length; i++) {
      const a = extras[i-1], b = extras[i];
      const w = Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x);
      const cost = w * (b.y + b.h - a.y) - a.w*a.h - b.w*b.h;
      if (cost < cheapest) { cheapest = cost; best = i-1; }
    }
    const a = extras[best], b = extras[best+1], x = Math.min(a.x, b.x);
    extras.splice(best, 2, { x, y: a.y, w: Math.max(a.x+a.w, b.x+b.w)-x, h: b.y+b.h-a.y });
  }
  const pixels = extras.reduce((sum, rect) => sum + rect.w * rect.h, exposed.w * exposed.h);
  // Even a large exposed band preserves previously displayed text and can
  // be split into smaller pieces when recovering from a slow full refresh.
  if (pixels >= area.w * area.h * .92) return area;
  return { ...exposed, scroll: { ...area, dy }, ...(extras.length && { extras }) };
}
