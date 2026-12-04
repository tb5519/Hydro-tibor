export interface CameraBeautySettings { whitening: number; smoothing: number; eyeBrightening: number; lipTint: number; blush: number }
export interface CameraEyeRegion { x: number; y: number; radiusX: number; radiusY: number }

export const DEFAULT_TEACHER_BEAUTY: CameraBeautySettings = { whitening: 20, smoothing: 25, eyeBrightening: 20, lipTint: 0, blush: 0 };

export function normalizeBeautySettings(value: unknown): CameraBeautySettings {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const amount = (key: string, fallback: number) => typeof input[key] === 'number' && Number.isFinite(input[key])
    ? Math.max(0, Math.min(100, Math.round(input[key] as number))) : fallback;
  return { whitening: amount('whitening', 20), smoothing: amount('smoothing', 25), eyeBrightening: amount('eyeBrightening', 20),
    lipTint: amount('lipTint', 0), blush: amount('blush', 0) };
}


interface FaceBounds { left: number; right: number; top: number; bottom: number; count: number; brightness: number }
interface CameraFeatures { eyes: CameraEyeRegion[]; lips?: CameraEyeRegion; cheeks: CameraEyeRegion[]; lipThreshold: number }
const NO_FEATURES: CameraFeatures = { eyes: [], cheeks: [], lipThreshold: 1 };

/** Analyze a small, unmirrored camera frame once for all enabled effects. */
export function detectCameraFeatures(pixels: ArrayLike<number>, width: number, height: number,
  findEyes = true, findColor = true): CameraFeatures {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 32 || height < 24
    || width > 192 || height > 144 || pixels.length < width * height * 4) return NO_FEATURES;
  const size = width * height;
  const skin = new Uint8Array(size);
  const luminance = new Float32Array(size);
  const white = new Uint8Array(size);
  for (let index = 0; index < size; index++) {
    const r = pixels[index * 4] / 255; const g = pixels[index * 4 + 1] / 255; const b = pixels[index * 4 + 2] / 255;
    const y = .299 * r + .587 * g + .114 * b;
    const cb = .5 - .168736 * r - .331264 * g + .5 * b;
    const cr = .5 + .5 * r - .418688 * g - .081312 * b;
    luminance[index] = y;
    skin[index] = Number(y > .12 && y < .94 && cb > .27 && cb < .56 && cr > .525 && cr < .77 && r - b > .025);
    white[index] = Number(y > .43 && Math.max(r, g, b) - Math.min(r, g, b) < .14 && !skin[index]);
  }
  const queue = new Int32Array(size);
  const faces: FaceBounds[] = [];
  for (let start = 0; start < size; start++) {
    if (skin[start] !== 1) continue;
    let head = 0; let tail = 1; queue[0] = start; skin[start] = 2;
    let left = width; let top = height; let right = 0; let bottom = 0; let brightness = 0;
    while (head < tail) {
      const index = queue[head++]; const x = index % width; const y = Math.floor(index / width);
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
      brightness += luminance[index];
      for (const next of [x > 0 ? index - 1 : -1, x + 1 < width ? index + 1 : -1,
        y > 0 ? index - width : -1, y + 1 < height ? index + width : -1]) {
        if (next >= 0 && skin[next] === 1) { skin[next] = 2; queue[tail++] = next; }
      }
    }
    const w = right - left + 1; const h = bottom - top + 1;
    if (tail >= size * .025 && w >= 18 && h >= 22 && w / h >= .44 && w / h <= 1.35 && tail / (w * h) >= .33) {
      faces.push({ left, top, right, bottom, count: tail, brightness: brightness / tail });
    }
  }
  if (faces.length !== 1) return NO_FEATURES;
  const face = faces[0];
  const eyes = findEyes ? locateEyes(width, height, face, skin, luminance, white, queue) : [];
  if (!findColor) return { ...NO_FEATURES, eyes };
  return locateFaceColor(pixels, width, height, face, skin, queue, eyes);
}

/** Require independent dark detail with visible sclera on both sides of both eyes. */
export function detectCameraEyes(pixels: ArrayLike<number>, width: number, height: number): CameraEyeRegion[] {
  return detectCameraFeatures(pixels, width, height, true, false).eyes;
}
function locateEyes(width: number, height: number, face: FaceBounds, skin: Uint8Array, luminance: Float32Array,
  white: Uint8Array, queue: Int32Array): CameraEyeRegion[] {
  const size = width * height;
  const fw = face.right - face.left + 1; const fh = face.bottom - face.top + 1;
  const top = Math.ceil(face.top + fh * .12); const bottom = Math.floor(face.top + fh * .61);
  const left = Math.ceil(face.left + fw * .10); const right = Math.floor(face.right - fw * .10);
  const dark = new Uint8Array(size);
  const threshold = Math.min(.39, face.brightness * .72);
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
    const index = y * width + x;
    if (luminance[index] < threshold) dark[index] = 1;
  }
  const candidates: Array<CameraEyeRegion & { score: number }> = [];
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
    const start = y * width + x;
    if (dark[start] !== 1) continue;
    let head = 0; let tail = 1; queue[0] = start; dark[start] = 2;
    let minX = x; let maxX = x; let minY = y; let maxY = y;
    while (head < tail) {
      const index = queue[head++]; const px = index % width; const py = Math.floor(index / width);
      minX = Math.min(minX, px); maxX = Math.max(maxX, px); minY = Math.min(minY, py); maxY = Math.max(maxY, py);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = px + dx; const ny = py + dy; const next = ny * width + nx;
        if (nx >= left && nx <= right && ny >= top && ny <= bottom && dark[next] === 1) {
          dark[next] = 2; queue[tail++] = next;
        }
      }
    }
    const cw = maxX - minX + 1; const ch = maxY - minY + 1;
    if (tail < 2 || cw < fw * .025 || cw > fw * .24 || ch > fh * .13 || cw / ch < .40 || cw / ch > 7) continue;
    const cx = (minX + maxX) / 2; const cy = (minY + maxY) / 2;
    const rx = Math.max(2, fw * .065, cw * .9); const ry = Math.max(1.5, fh * .035, ch * .7);
    let whites = 0; let whitesLeft = 0; let whitesRight = 0;
    let eyeLeft = minX; let eyeRight = maxX; let eyeTop = minY; let eyeBottom = maxY;
    for (let py = Math.max(top, Math.floor(cy - ry)); py <= Math.min(bottom, Math.ceil(cy + ry)); py++) {
      for (let px = Math.max(left, Math.floor(cx - rx)); px <= Math.min(right, Math.ceil(cx + rx)); px++) {
        if (!white[py * width + px]) continue;
        whites++; if (px < cx - .5) whitesLeft++; if (px > cx + .5) whitesRight++;
        eyeLeft = Math.min(eyeLeft, px); eyeRight = Math.max(eyeRight, px); eyeTop = Math.min(eyeTop, py); eyeBottom = Math.max(eyeBottom, py);
      }
    }
    if (whites < 3 || !whitesLeft || !whitesRight || eyeRight - eyeLeft > fw * .32 || eyeBottom - eyeTop > fh * .14) continue;
    // Require skin above and below the eye; image/background highlights at a
    // face boundary are insufficient evidence of an eye.
    let skinRing = 0; let ring = 0;
    for (const py of [Math.floor(eyeTop - 2), Math.ceil(eyeBottom + 2)]) {
      for (let px = Math.floor(eyeLeft); px <= Math.ceil(eyeRight); px++) {
        if (py < 0 || py >= height || px < 0 || px >= width) continue;
        ring++; if (skin[py * width + px]) skinRing++;
      }
    }
    if (!ring || skinRing / ring < .55) continue;
    candidates.push({ x: ((eyeLeft + eyeRight) / 2 + .5) / width, y: ((eyeTop + eyeBottom) / 2 + .5) / height,
      radiusX: (eyeRight - eyeLeft + 2) / (2 * width), radiusY: (eyeBottom - eyeTop + 2) / (2 * height), score: whites });
  }
  const pairs: Array<{ eyes: CameraEyeRegion[]; score: number }> = [];
  for (let first = 0; first < candidates.length; first++) for (let second = first + 1; second < candidates.length; second++) {
    const a = candidates[first]; const b = candidates[second];
    const dx = Math.abs(a.x - b.x) * width; const dy = Math.abs(a.y - b.y) * height;
    const center = (a.x + b.x) * width / 2;
    if (dx < fw * .23 || dx > fw * .70 || dy > Math.max(2, fh * .055)
      || Math.abs(center - (face.left + face.right) / 2) > fw * .12
      || Math.max(a.radiusX, b.radiusX) / Math.min(a.radiusX, b.radiusX) > 1.8
      || Math.max(a.radiusY, b.radiusY) / Math.min(a.radiusY, b.radiusY) > 2) continue;
    pairs.push({ eyes: [a, b].sort((one, two) => one.x - two.x), score: a.score + b.score - dy * 2 });
  }
  pairs.sort((a, b) => b.score - a.score);
  if (!pairs.length || (pairs[1] && pairs[1].score > pairs[0].score * .85)) return [];
  return pairs[0].eyes.map(({ x, y, radiusX, radiusY }) => ({ x, y, radiusX, radiusY }));
}

/** Lips are pinker than the surrounding skin in camera RGB. Measure that difference
 * on this face so exposure and skin tone do not imply a fixed lipstick color. */
function locateFaceColor(pixels: ArrayLike<number>, width: number, height: number, face: FaceBounds,
  skin: Uint8Array, queue: Int32Array, eyes: CameraEyeRegion[]): CameraFeatures {
  const fw = face.right - face.left + 1; const fh = face.bottom - face.top + 1;
  const left = Math.ceil(face.left + .10 * fw); const right = Math.floor(face.right - .10 * fw);
  const pink = (index: number) => {
    const p = index * 4;
    return (pixels[p] + pixels[p + 2] - 2 * pixels[p + 1]) / Math.max(32, pixels[p]);
  };
  const bins = new Uint16Array(81);
  let samples = 0;
  for (let y = face.top + Math.ceil(.14 * fh); y <= face.bottom - .13 * fh; y += 2) {
    for (let x = left; x <= right; x += 2) {
      const index = y * width + x;
      if (!skin[index]) continue;
      bins[Math.max(0, Math.min(80, Math.round(pink(index) * 100)))]++;
      samples++;
    }
  }
  let median = 0; let sum = 0;
  while (median < 80 && sum + bins[median] < samples / 2) sum += bins[median++];
  const lipThreshold = median / 100 + .055;
  const candidates = new Uint8Array(width * height);
  const top = Math.max(face.top + Math.floor(.44 * fh), eyes.length ? Math.ceil(Math.max(...eyes.map(eye => eye.y)) * height + .12 * fh) : 0);
  const bottom = Math.floor(face.bottom - .08 * fh);
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
    const index = y * width + x; const p = index * 4;
    if (pink(index) > lipThreshold && pixels[p] > 35 && pixels[p] - pixels[p + 1] > 12 && pixels[p] > pixels[p + 2]) candidates[index] = 1;
  }
  let lips: CameraEyeRegion | undefined;
  let best = 0;
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
    const start = y * width + x;
    if (!candidates[start]) continue;
    let head = 0; let tail = 1; queue[0] = start; candidates[start] = 0;
    let x1 = x; let x2 = x; let y1 = y; let y2 = y; let strength = 0;
    while (head < tail) {
      const index = queue[head++]; const px = index % width; const py = Math.floor(index / width);
      x1 = Math.min(x1, px); x2 = Math.max(x2, px); y1 = Math.min(y1, py); y2 = Math.max(y2, py);
      strength += Math.min(.5, pink(index) - lipThreshold);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = px + dx; const ny = py + dy; const next = ny * width + nx;
        if (nx >= left && nx <= right && ny >= top && ny <= bottom && candidates[next]) {
          candidates[next] = 0; queue[tail++] = next;
        }
      }
    }
    const w = x2 - x1 + 1; const h = y2 - y1 + 1;
    if (w < Math.max(4, fw * .12) || w > fw * .60 || h > fh * .25 || w < 1.18 * h
      || tail < w * h * .30 || strength < tail * .035) continue;
    const cx = (x1 + x2 + 1) / 2; const cy = (y1 + y2 + 1) / 2;
    // Confirm the feature is inside facial skin, not a sign, clothing or a background object.
    const step = Math.max(2, Math.round(h * .55));
    const sides = [y1 - step, y2 + step].every(py => py >= 0 && py < height
      && [cx - w / 4, cx, cx + w / 4].filter(px => skin[py * width + Math.floor(px)]).length >= 2);
    if (sides && strength > best) {
      best = strength;
      lips = { x: cx / width, y: cy / height, radiusX: (w * .63 + .5) / width, radiusY: Math.max(h * .75 + .5, w * .19) / height };
    }
  }
  // A mouth is sufficient even with closed eyes. Use a measured eye pair when
  // glasses, neutral lip color or temporary occlusion make the mouth unreliable.
  const cheeks: CameraEyeRegion[] = [];
  if (lips || eyes.length === 2) {
    const cx = lips ? lips.x * width : (eyes[0].x + eyes[1].x) * width / 2;
    const cy = lips ? lips.y * height - .22 * fh : (eyes[0].y + eyes[1].y) * height / 2 + .19 * fh;
    const row = Math.max(0, Math.min(height - 1, Math.round(cy))) * width;
    // Measure the face at cheek height; hair, a neck or a jacket can enlarge its full bounds.
    const edge = (direction: number) => {
      let last = Math.round(cx);
      for (let px = last; px >= face.left && px <= face.right; px += direction) {
        if (skin[row + px]) last = px;
        else if (Math.abs(px - last) > Math.max(2, .035 * fw)) break;
      }
      return last;
    };
    const cheekLeft = edge(-1); const cheekRight = edge(1); const span = cheekRight - cheekLeft;
    if (span >= Math.max(11, .3 * fw)) {
      for (const side of [cheekLeft, cheekRight]) {
        const px = cx + (side - cx) * .56;
        if (skin[row + Math.round(px)]) cheeks.push({ x: px / width, y: cy / height, radiusX: Math.max(2, Math.abs(side - cx) * .49) / width,
          radiusY: Math.max(2, span * .18) / height });
      }
    }
  }
  return { eyes, cheeks, lips, lipThreshold };
}

const VERTEX_SHADER = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D u_image;
uniform vec2 u_texel;
uniform float u_whitening;
uniform float u_smoothing;
uniform vec2 u_smoothing_radius;
uniform float u_smoothing_range;
uniform float u_eye_brightening;
uniform vec4 u_eye_left;
uniform vec4 u_eye_right;
uniform float u_lip_tint;
uniform float u_blush;
uniform float u_lip_threshold;
uniform vec4 u_lips;
uniform vec4 u_cheek_left;
uniform vec4 u_cheek_right;
varying vec2 v_uv;

float skinMask(vec3 color) {
  float y = dot(color, vec3(0.299, 0.587, 0.114));
  float cb = 0.5 + dot(color, vec3(-0.168736, -0.331264, 0.5));
  float cr = 0.5 + dot(color, vec3(0.5, -0.418688, -0.081312));
  float chroma = smoothstep(0.27, 0.33, cb) * (1.0 - smoothstep(0.52, 0.58, cb))
    * smoothstep(0.48, 0.53, cr) * (1.0 - smoothstep(0.71, 0.78, cr));
  float warmth = smoothstep(-0.04, 0.04, color.r - color.b);
  float exposure = smoothstep(0.025, 0.12, y) * (1.0 - smoothstep(0.92, 1.0, y));
  return clamp(chroma * warmth * exposure, 0.0, 1.0);
}

void addSample(vec2 offset, float radius, float spatialWeight, vec3 center, inout vec3 sum, inout float total) {
  vec3 neighbor = texture2D(u_image, v_uv + offset * u_texel * radius).rgb;
  vec3 difference = neighbor - center;
  float luminanceEdge = abs(dot(difference, vec3(0.299, 0.587, 0.114)));
  float edgeProtection = 1.0 - smoothstep(0.11, 0.27, luminanceEdge);
  float weight = spatialWeight * exp(-dot(difference, difference) * u_smoothing_range)
    * skinMask(neighbor) * edgeProtection;
  sum += neighbor * weight;
  total += weight;
}

float eyeMask(vec4 eye) {
  vec2 offset = (v_uv - eye.xy) / max(eye.zw, vec2(0.0001));
  return 1.0 - smoothstep(0.50, 1.0, dot(offset, offset));
}

float cheekMask(vec4 cheek) {
  vec2 offset = (v_uv - cheek.xy) / max(cheek.zw, vec2(0.0001));
  return 1.0 - smoothstep(0.0, 1.0, dot(offset, offset));
}

void main() {
  vec3 center = texture2D(u_image, v_uv).rgb;
  float mask = skinMask(center);
  vec3 color = center;
  if (u_smoothing > 0.0) {
    vec3 sum = center;
    float total = 1.0;
    addSample(vec2(-1.0, -1.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(0.0, -1.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(1.0, -1.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(-1.0, 0.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(1.0, 0.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(-1.0, 1.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(0.0, 1.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(1.0, 1.0), u_smoothing_radius.x, 1.0, center, sum, total);
    addSample(vec2(-1.0, -1.0), u_smoothing_radius.y, 0.65, center, sum, total);
    addSample(vec2(0.0, -1.0), u_smoothing_radius.y, 0.65, center, sum, total);
    addSample(vec2(1.0, -1.0), u_smoothing_radius.y, 0.65, center, sum, total);
    addSample(vec2(-1.0, 0.0), u_smoothing_radius.y, 0.65, center, sum, total);
    addSample(vec2(1.0, 0.0), u_smoothing_radius.y, 0.65, center, sum, total);
    addSample(vec2(-1.0, 1.0), u_smoothing_radius.y, 0.65, center, sum, total);
    addSample(vec2(0.0, 1.0), u_smoothing_radius.y, 0.65, center, sum, total);
    addSample(vec2(1.0, 1.0), u_smoothing_radius.y, 0.65, center, sum, total);
    color = mix(center, sum / total, u_smoothing * sqrt(mask));
  }
  color += (vec3(1.0) - color) * color * (u_whitening * 0.5 * mask);
  if (u_eye_brightening > 0.0) {
    float y = dot(center, vec3(0.299, 0.587, 0.114));
    float chroma = max(max(center.r, center.g), center.b) - min(min(center.r, center.g), center.b);
    float sclera = smoothstep(0.40, 0.62, y) * (1.0 - smoothstep(0.10, 0.22, chroma));
    float eyes = max(eyeMask(u_eye_left), eyeMask(u_eye_right));
    color += (vec3(1.0) - color) * (0.40 * u_eye_brightening * sclera * eyes);
  }
  if (u_lip_tint > 0.0) {
    float pink = (center.r + center.b - 2.0 * center.g) / max(0.125, center.r);
    float pigment = smoothstep(u_lip_threshold - 0.02, u_lip_threshold + 0.075, pink)
      * smoothstep(0.035, 0.10, center.r - center.g) * smoothstep(0.085, 0.20, center.r);
    color += u_lip_tint * eyeMask(u_lips) * pigment
      * vec3(0.24 * (1.0 - color.r), -0.25 * color.g, -0.16 * color.b);
  }
  if (u_blush > 0.0) {
    float cheeks = max(cheekMask(u_cheek_left), cheekMask(u_cheek_right));
    color += u_blush * cheeks * mask
      * vec3(0.30 * (1.0 - color.r), -0.12 * color.g, -0.055 * color.b);
  }
  gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}`;

const RAW_STATUS = '摄像头美颜暂不可用，当前使用原画。';
const EYE_STATUS = '正在寻找双眼，识别后自动启用亮眼。';
const FACE_STATUS = '正在定位面部，识别后自动调节气色。';
interface BeautyOptions { now?: () => number; createAnalysisCanvas?: () => HTMLCanvasElement }

/** The caller displays and encodes this same GPU canvas; no CPU pixel pass is needed. */
export function createTeacherCameraBeauty(canvas: HTMLCanvasElement, onStatus?: (message: string) => void, options: BeautyOptions = {}) {
  let gl: WebGLRenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let texture: WebGLTexture | null = null;
  let buffer: WebGLBuffer | null = null;
  let shaders: WebGLShader[] = [];
  let uniforms: { image: WebGLUniformLocation; texel: WebGLUniformLocation;
    whitening: WebGLUniformLocation; smoothing: WebGLUniformLocation;
    smoothingRadius: WebGLUniformLocation; smoothingRange: WebGLUniformLocation;
    eyeBrightening: WebGLUniformLocation; eyeLeft: WebGLUniformLocation; eyeRight: WebGLUniformLocation;
    lipTint: WebGLUniformLocation; blush: WebGLUniformLocation; lipThreshold: WebGLUniformLocation;
    lips: WebGLUniformLocation; cheekLeft: WebGLUniformLocation; cheekRight: WebGLUniformLocation } | null = null;
  let disposed = false;
  let failed = false;
  let lost = false;
  let lastStatus = '';
  let analysisCanvas: HTMLCanvasElement | null = null;
  let analysisContext: CanvasRenderingContext2D | null = null;
  let lastDetectionAt = -Infinity;
  let features: CameraFeatures = NO_FEATURES;
  let trackingColor = false; let trackingEyes = false;
  let trackedSource: HTMLVideoElement | null = null;
  let trackedWidth = 0; let trackedHeight = 0;
  let trackedStream: HTMLVideoElement['srcObject'] | undefined;
  let trackedTime = -1;
  const clock = options.now || (() => typeof performance !== 'undefined' ? performance.now() : Date.now());
  const clearFeatures = () => { features = NO_FEATURES; lastDetectionAt = -Infinity; };
  function currentFeatures(source: HTMLVideoElement, findEyes: boolean, findColor: boolean) {
    if (!findEyes && !findColor) { clearFeatures(); return NO_FEATURES; }
    if (source !== trackedSource || source.videoWidth !== trackedWidth || source.videoHeight !== trackedHeight
      || source.srcObject !== trackedStream || (Number.isFinite(source.currentTime) && source.currentTime < trackedTime)
      || trackingColor !== findColor || trackingEyes !== findEyes) {
      clearFeatures(); trackedSource = source; trackedWidth = source.videoWidth; trackedHeight = source.videoHeight;
      trackedStream = source.srcObject; trackingColor = findColor; trackingEyes = findEyes;
    }
    if (Number.isFinite(source.currentTime)) trackedTime = source.currentTime;
    const at = clock();
    if (!Number.isFinite(at)) { clearFeatures(); return NO_FEATURES; }
    if (at < lastDetectionAt) clearFeatures();
    if (at - lastDetectionAt < (findColor ? 150 : 250)) return features;
    lastDetectionAt = at;
    features = NO_FEATURES;
    try {
      if (!analysisCanvas) {
        analysisCanvas = options.createAnalysisCanvas?.() || canvas.ownerDocument?.createElement('canvas') || null;
        if (!analysisCanvas) return features;
        analysisContext = analysisCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!analysisContext) return features;
      const scale = Math.min(160 / source.videoWidth, 120 / source.videoHeight);
      const width = Math.round(source.videoWidth * scale);
      const height = Math.round(source.videoHeight * scale);
      if (width < 32 || height < 24) return features;
      if (analysisCanvas.width !== width) analysisCanvas.width = width;
      if (analysisCanvas.height !== height) analysisCanvas.height = height;
      analysisContext.drawImage(source, 0, 0, width, height);
      features = detectCameraFeatures(analysisContext.getImageData(0, 0, width, height).data, width, height, findEyes, findColor);
    } catch { /* Leave the camera untouched when local detection is unavailable. */ }
    return features;
  }
  function setRegionUniform(location: WebGLUniformLocation, region?: CameraEyeRegion) {
    gl!.uniform4f(location, region?.x || 0, region ? 1 - region.y : 0, region?.radiusX || .0001, region?.radiusY || .0001);
  }

  function status(message: string) {
    if (message === lastStatus || disposed) return;
    lastStatus = message;
    try { onStatus?.(message); } catch { /* UI status cannot interrupt camera delivery. */ }
  }
  function releaseResources() {
    if (gl) {
      const remove = (action: () => void) => { try { action(); } catch { /* Context may already be lost. */ } };
      if (texture) remove(() => gl!.deleteTexture(texture));
      if (buffer) remove(() => gl!.deleteBuffer(buffer));
      if (program) remove(() => gl!.deleteProgram(program));
      for (const shader of shaders) remove(() => gl!.deleteShader(shader));
    }
    program = null; texture = null; buffer = null; shaders = []; uniforms = null;
  }
  function fail() {
    releaseResources(); failed = true; status(RAW_STATUS);
  }
  function initialize() {
    try {
      const options: WebGLContextAttributes = { alpha: false, depth: false, stencil: false,
        antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true };
      gl = (canvas.getContext('webgl', options) || canvas.getContext('experimental-webgl', options)) as WebGLRenderingContext | null;
      if (!gl || gl.isContextLost()) throw new Error('WebGL unavailable');
      const shader = (type: number, source: string) => {
        const value = gl!.createShader(type);
        if (!value) throw new Error('Unable to allocate camera shader');
        shaders.push(value); gl!.shaderSource(value, source); gl!.compileShader(value);
        if (!gl!.getShaderParameter(value, gl!.COMPILE_STATUS)) throw new Error('Unable to compile camera shader');
        return value;
      };
      const vertex = shader(gl.VERTEX_SHADER, VERTEX_SHADER);
      const fragment = shader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
      program = gl.createProgram();
      if (!program) throw new Error('Unable to allocate camera program');
      gl.attachShader(program, vertex); gl.attachShader(program, fragment); gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Unable to link camera shader');
      gl.useProgram(program);
      buffer = gl.createBuffer(); texture = gl.createTexture();
      if (!buffer || !texture) throw new Error('Unable to allocate camera resources');
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, 'a_position');
      if (position < 0) throw new Error('Camera position is unavailable');
      gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      const uniform = (name: string) => {
        const value = gl!.getUniformLocation(program!, name);
        if (value === null) throw new Error('Camera parameter is unavailable');
        return value;
      };
      uniforms = { image: uniform('u_image'), texel: uniform('u_texel'),
        whitening: uniform('u_whitening'), smoothing: uniform('u_smoothing'),
        smoothingRadius: uniform('u_smoothing_radius'), smoothingRange: uniform('u_smoothing_range'),
        eyeBrightening: uniform('u_eye_brightening'), eyeLeft: uniform('u_eye_left'), eyeRight: uniform('u_eye_right'),
        lipTint: uniform('u_lip_tint'), blush: uniform('u_blush'), lipThreshold: uniform('u_lip_threshold'),
        lips: uniform('u_lips'), cheekLeft: uniform('u_cheek_left'), cheekRight: uniform('u_cheek_right') };
      gl.uniform1i(uniforms.image, 0); status('');
      return true;
    } catch { fail(); return false; }
  }
  const contextLost = (event: Event) => {
    if (disposed) return;
    event.preventDefault(); lost = true; clearFeatures(); releaseResources(); status(RAW_STATUS);
  };
  const contextRestored = () => {
    if (disposed) return;
    releaseResources(); gl = null; clearFeatures(); lost = false; failed = false;
  };
  canvas.addEventListener('webglcontextlost', contextLost);
  canvas.addEventListener('webglcontextrestored', contextRestored);

  return {
    process(source: HTMLVideoElement, settings: CameraBeautySettings, targetWidth = 960): HTMLVideoElement | HTMLCanvasElement {
      const value = normalizeBeautySettings(settings);
      if (disposed) return source;
      if (!value.whitening && !value.smoothing && !value.eyeBrightening && !value.lipTint && !value.blush) { clearFeatures(); status(''); return source; }
      if (!Number.isFinite(source.videoWidth) || !Number.isFinite(source.videoHeight)
        || source.videoWidth <= 0 || source.videoHeight <= 0) { clearFeatures(); return source; }
      if (failed || lost || (gl && gl.isContextLost())) {
        if (!failed && !lost) lost = true;
        status(RAW_STATUS);
        return source;
      }
      const findColor = value.lipTint > 0 || value.blush > 0;
      const observed = currentFeatures(source, value.eyeBrightening > 0 || value.blush > 0, findColor);
      const eyeAmount = observed.eyes.length === 2 ? value.eyeBrightening : 0;
      const lipAmount = observed.lips ? value.lipTint : 0;
      const blushAmount = observed.cheeks.length ? value.blush : 0;
      const message = findColor && !blushAmount && !lipAmount ? FACE_STATUS : value.eyeBrightening && !eyeAmount ? EYE_STATUS : '';
      if (!value.whitening && !value.smoothing && !eyeAmount && !lipAmount && !blushAmount) { status(message); return source; }
      const scale = Math.min(1, targetWidth / source.videoWidth, targetWidth * 9 / 16 / source.videoHeight);
      const width = Math.max(1, Math.floor(source.videoWidth * scale));
      const height = Math.max(1, Math.floor(source.videoHeight * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      if ((!gl || !program) && !initialize()) return source;
      if (!gl || !program || !uniforms || disposed) return source;
      try {
        gl.viewport(0, 0, width, height); gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        gl.uniform2f(uniforms.texel, 1 / width, 1 / height);
        gl.uniform1f(uniforms.whitening, value.whitening / 100);
        // Widen the neighborhood as the slider rises so 720p texture changes
        // remain visible after the camera is scaled into a floating tile.
        const smoothingResponse = Math.pow(value.smoothing / 100, .65);
        gl.uniform1f(uniforms.smoothing, .96 * smoothingResponse);
        gl.uniform2f(uniforms.smoothingRadius, 1.3 + 1.7 * smoothingResponse, 3 + 6 * smoothingResponse);
        gl.uniform1f(uniforms.smoothingRange, 70 - 52 * smoothingResponse);
        gl.uniform1f(uniforms.eyeBrightening, eyeAmount / 100);
        setRegionUniform(uniforms.eyeLeft, observed.eyes[0]); setRegionUniform(uniforms.eyeRight, observed.eyes[1]);
        gl.uniform1f(uniforms.lipTint, lipAmount / 100); gl.uniform1f(uniforms.blush, blushAmount / 100);
        gl.uniform1f(uniforms.lipThreshold, observed.lipThreshold); setRegionUniform(uniforms.lips, observed.lips);
        setRegionUniform(uniforms.cheekLeft, observed.cheeks[0]); setRegionUniform(uniforms.cheekRight, observed.cheeks[1]);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        // WebGL reports upload/draw faults through its error queue as well as
        // exceptions. A failed GPU frame must never replace the raw camera.
        if (gl.getError() !== gl.NO_ERROR) { fail(); return source; }
        status(message);
        return canvas;
      } catch { fail(); return source; }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('webglcontextlost', contextLost);
      canvas.removeEventListener('webglcontextrestored', contextRestored);
      releaseResources(); gl = null; clearFeatures(); trackedSource = null;
      if (analysisCanvas) { analysisCanvas.width = 0; analysisCanvas.height = 0; }
      analysisContext = null; analysisCanvas = null;
      canvas.width = 0; canvas.height = 0;
    },
  };
}
