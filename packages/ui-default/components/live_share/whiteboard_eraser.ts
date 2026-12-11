export type InkPoint = [number, number];
type Interval = [number, number];

const wholeSegment: Interval = [0, 1];
const epsilon = 1e-10;
const dot = (a: InkPoint, b: InkPoint) => a[0] * b[0] + a[1] * b[1];
const subtract = (a: InkPoint, b: InkPoint): InkPoint => [a[0] - b[0], a[1] - b[1]];
const samePoint = (a: InkPoint, b: InkPoint) => a[0] === b[0] && a[1] === b[1];

function range(a: number, b: number): Interval | null {
  const start = Math.max(0, Math.min(a, b));
  const end = Math.min(1, Math.max(a, b));
  return start <= end ? [start, end] : null;
}

function between(origin: number, movement: number, low: number, high: number): Interval | null {
  if (!movement) return origin >= low && origin <= high ? wholeSegment : null;
  return range((low - origin) / movement, (high - origin) / movement);
}

function pointAt(a: InkPoint, b: InkPoint, t: number): InkPoint {
  if (t <= 0) return a;
  if (t >= 1) return b;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** Clip freehand paths against the round area swept by a pointer move. */
export function clipInk(paths: InkPoint[][], from: InkPoint, to: InkPoint, radius: number): InkPoint[][] | null {
  const axis = subtract(to, from);
  const length = Math.hypot(...axis);
  const direction: InkPoint = length ? [axis[0] / length, axis[1] / length] : [1, 0];
  const normal: InkPoint = [-direction[1], direction[0]];
  const caps = length ? [from, to] : [from];
  const left = Math.min(from[0], to[0]) - radius;
  const right = Math.max(from[0], to[0]) + radius;
  const top = Math.min(from[1], to[1]) - radius;
  const bottom = Math.max(from[1], to[1]) + radius;

  function pointErased(point: InkPoint) {
    const offset = subtract(point, from);
    const t = Math.max(0, Math.min(length, dot(offset, direction)));
    return Math.hypot(offset[0] - direction[0] * t, offset[1] - direction[1] * t) <= radius;
  }

  function erasedInterval(a: InkPoint, b: InkPoint): Interval | null {
    if (Math.min(a[0], b[0]) > right || Math.max(a[0], b[0]) < left
      || Math.min(a[1], b[1]) > bottom || Math.max(a[1], b[1]) < top) return null;
    if (samePoint(a, b)) return pointErased(a) ? wholeSegment : null;
    const delta = subtract(b, a);
    const inkLength = Math.hypot(...delta);
    const inkDirection: InkPoint = [delta[0] / inkLength, delta[1] / inkLength];
    const offset = subtract(a, from);
    let first = 1, last = 0;

    // The capsule is the union of its rectangular middle and two round caps.
    if (length) {
      const along = between(dot(offset, direction), dot(delta, direction), 0, length);
      const across = between(dot(offset, normal), dot(delta, normal), -radius, radius);
      if (along && across) {
        first = Math.max(along[0], across[0]);
        last = Math.min(along[1], across[1]);
        if (first > last) { first = 1; last = 0; }
      }
    }
    for (const center of caps) {
      const relative = subtract(center, a);
      const perpendicular = Math.abs(relative[0] * inkDirection[1] - relative[1] * inkDirection[0]);
      if (perpendicular > radius) continue;
      const projection = dot(relative, inkDirection) / inkLength;
      const half = Math.sqrt((radius - perpendicular) * (radius + perpendicular)) / inkLength;
      const interval = range(projection - half, projection + half);
      if (!interval) continue;
      first = Math.min(first, interval[0]);
      last = Math.max(last, interval[1]);
    }
    // Its intersection with any line is contiguous. A tangent removes no ink length.
    return last - first > epsilon ? [first, last] : null;
  }

  const result: InkPoint[][] = [];
  let changed = false;
  for (const path of paths) {
    if (path.length < 2) {
      if (path.length && pointErased(path[0])) changed = true;
      else if (path.length) result.push(path);
      continue;
    }
    let fragment: InkPoint[] = [];
    const append = (point: InkPoint) => {
      if (!fragment.length || !samePoint(fragment[fragment.length - 1], point)) fragment.push(point);
    };
    const finish = () => {
      if (fragment.length) result.push(fragment);
      fragment = [];
    };
    for (let index = 1; index < path.length; index++) {
      const a = path[index - 1], b = path[index];
      const erased = erasedInterval(a, b);
      if (!erased) { append(a); append(b); continue; }
      changed = true;
      const [first, last] = erased;
      if (first > epsilon) { append(a); append(pointAt(a, b, first)); }
      finish();
      if (last < 1 - epsilon) { append(pointAt(a, b, last)); append(b); }
    }
    finish();
  }
  return changed ? result : null;
}

export function rectangleOutline(x: number, y: number, width: number, height: number): InkPoint[] {
  return [[x, y], [x + width, y], [x + width, y + height], [x, y + height], [x, y]];
}

export function ellipseOutline(x: number, y: number, width: number, height: number): InkPoint[] {
  const radiusX = width / 2, radiusY = height / 2;
  const segments = Math.max(24, Math.min(512, Math.ceil(Math.PI * Math.sqrt(Math.max(width, height)))));
  const points: InkPoint[] = [];
  for (let i = 0; i < segments; i++) {
    const angle = 2 * Math.PI * i / segments;
    points.push([x + radiusX + radiusX * Math.cos(angle), y + radiusY + radiusY * Math.sin(angle)]);
  }
  points.push(points[0]);
  return points;
}
