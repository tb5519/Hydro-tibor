type Center = { x: number; y: number };

const COLORS = ['#ed2dab', '#10dab9', '#4857ee', '#111111', '#fafafa'];
const PATTERNS = [[0, 1, 2, 0, 1], [1, 0, 2, 1, 0]];
const CHIP = 7;
const BAR_HEIGHT = 10;
let nextChallenge = Math.floor(Math.random() * 0x100000);
type Anchor = { bar: HTMLCanvasElement; signature: number[] };

/** These brief optical references bind a browser viewport to the monitor the learner
 * actually selected. Screen dimensions alone cannot identify a monitor or its browser chrome. */
export function createScreenAnchors(host: HTMLElement) {
  // A decoder can still hold the previous monitor frame when a new stroke arrives.
  // Each pair carries its own 20-bit challenge, split across the two bars.
  let code = nextChallenge;
  nextChallenge = (nextChallenge + 1) % 0x100000;
  return PATTERNS.map((pattern, index) => {
    const bar = host.ownerDocument.createElement('canvas');
    bar.width = CHIP * pattern.length; bar.height = 2 * BAR_HEIGHT;
    bar.dataset.lessonInkAnchor = String(index);
    bar.style.cssText = 'all:initial;display:block;position:absolute;pointer-events:none;' +
      'width:' + bar.width + 'px;height:' + bar.height + 'px;' + (index ? 'right:9%;top:14%' : 'left:9%;bottom:20%');
    const ctx = bar.getContext('2d');
    const signature = pattern.map(() => {
      const color = [0, 1, 3, 4][code % 4]; code = Math.floor(code / 4); return color;
    });
    if (ctx) for (const [row, chips] of [pattern, signature].entries()) {
      chips.forEach((color, i) => {
        ctx.fillStyle = COLORS[color]; ctx.fillRect(i * CHIP, row * BAR_HEIGHT, CHIP, BAR_HEIGHT);
      });
    }
    host.append(bar);
    return { bar, signature };
  });
}

// Check runs of the blue center chip first. Only those candidates require reading the four flanking chips.
function locateScreenAnchors(frame: ImageData, anchors: Anchor[]): [Center, Center] | null {
  const { width, height, data } = frame;
  type Hit = { x: number; firstY: number; lastY: number; count: number; step: number };
  const hits: Hit[][] = [[], []];
  function color(i: number) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (b > 150 && b - g > 76 && b - r > 80) return 2;
    if (r > 155 && r - g > 80 && b - g > 45 && r > b + 18) return 0;
    if (g > 150 && g - r > 90 && b - r > 70 && g > b + 8) return 1;
    if (Math.max(r, g, b) < 66) return 3;
    if (Math.min(r, g, b) > 191) return 4;
    return -1;
  }
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4, blue = data[i + 2];
      if (blue <= 150 || blue - data[i + 1] <= 76 || blue - data[i] <= 80) continue;
      const left = x;
      while (x + 1 < width && color(row + (x + 1) * 4) === 2) x++;
      const length = x - left + 1, mid = (left + x) / 2;
      if (length < 2 || length > 96) continue;
      for (const step of [length, length + 1, length - 1]) {
        if (mid - 2 * step < 0 || mid + 2 * step >= width) continue;
        const pixel = (n: number) => color(row + Math.round(mid + n * step) * 4);
        const a = pixel(-2), b = pixel(-1);
        if ((a !== 0 && a !== 1) || b !== 1 - a || pixel(1) !== a || pixel(2) !== b) continue;
        const candidates = hits[a];
        const last = candidates.find(h => h.lastY === y - 1 && Math.abs(h.x - mid) <= 2);
        if (last) { last.lastY = y; last.count++; }
        else candidates.push({ x: mid, firstY: y, lastY: y, count: 1, step });
        // Ambiguous/noisy images must not monopolize the UI thread.
        if (candidates.length > 32) return null;
        break;
      }
    }
  }
  const centers = hits.map((group, index) => {
    const solid = group.filter(hit => {
      if (hit.count < 2) return false;
      const row = Math.round(hit.lastY + hit.count / 2);
      if (row >= height) return false;
      return [hit.step, hit.step + 1, hit.step - 1].some(step => step > 0 && anchors[index].signature.every((c, i) => {
        const x = Math.round(hit.x + (i - 2) * step);
        return x >= 0 && x < width && color((row * width + x) * 4) === c;
      }));
    });
    return solid.length === 1 ? { x: solid[0].x + .5, y: (solid[0].firstY + solid[0].lastY + 1) / 2 } : null;
  });
  return centers[0] && centers[1] ? [centers[0], centers[1]] : null;
}

export function screenProjection(frame: ImageData, host: HTMLElement, anchors: Anchor[]) {
  const points = locateScreenAnchors(frame, anchors);
  if (!points) return null;
  const origin = host.getBoundingClientRect();
  const local = anchors.map(({ bar }) => {
    const rect = bar.getBoundingClientRect();
    return { x: rect.left + rect.width / 2 - origin.left, y: rect.top + rect.height / 4 - origin.top };
  });
  const scaleX = (local[1].x - local[0].x) / (points[1].x - points[0].x);
  const scaleY = (local[1].y - local[0].y) / (points[1].y - points[0].y);
  if (!(scaleX > 0 && scaleY > 0) || !Number.isFinite(scaleX + scaleY) || Math.abs(scaleX / scaleY - 1) > .04) return null;
  return { x: local[0].x - points[0].x * scaleX, y: local[0].y - points[0].y * scaleY, scaleX, scaleY };
}
