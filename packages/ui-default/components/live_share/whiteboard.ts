import { clipInk, ellipseOutline, rectangleOutline, type InkPoint as Point } from './whiteboard_eraser';

export type WhiteboardItem = {
  id: string;
  kind: 'stroke' | 'rect' | 'ellipse' | 'text' | 'image';
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text?: string;
  points?: [number, number][];
  breaks?: number[];
  imageId?: string;
  version?: number;
};

export interface WhiteboardPreview extends Omit<WhiteboardItem, 'id' | 'imageId' | 'version' | 'kind'> {
  kind: Exclude<WhiteboardItem['kind'], 'image'>;
  editBase?: number;
}

interface BoardActions {
  onEdit(item: WhiteboardItem, imageData?: string): void;
  onRemove(id: string): void;
  imageUrl(id: string): string;
  onClose?(): void;
  personal?: boolean;
  companion?: boolean;
  onPreview?(id: string, item: WhiteboardPreview | null): void;
  onViewport?(top: number): void;
  onStudentEditingChange?(allowed: boolean): void;
}
type Tool = 'select' | 'stroke' | 'eraser' | 'rect' | 'ellipse' | 'text';
const worldWidth = 960;
const yLimit = 990_000_000;
const imageLimit = 240 * 1024;
const doubleTapMs = 330;
const tapSlop = 5;
const previewInterval = 34;
const previewHeartbeat = 5000;
const previewExpiry = 15000;
const previewPointLimit = 128;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const colors = [ ['墨蓝', '#263950'], ['海蓝', '#2563eb'], ['松绿', '#087f72'], ['珊瑚', '#ce4c51'] ];
const icons = {
  board: 'M3 4h18v13H3z M8 21l4-4 4 4',
  select: 'M5 3l14 10-7 1-3 7z', stroke: 'M4 20l4-1 12-12-3-3L5 16z M14 7l3 3',
  eraser: 'M3.5 14.5 14 4a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3l-9 9H8.5z M8 10l7 7 M11 20h10',
  rect: 'M4 5h16v14H4z', ellipse: 'M21 12a9 7 0 1 1-18 0 9 7 0 1 1 18 0z',
  text: 'M4 6V4h16v2 M12 4v16 M8 20h8', image: 'M3 4h18v16H3z M4 17l5-5 4 4 3-3 4 4 M15 9h.01',
  remove: 'M4 6h16 M9 6V3h6v3 M7 6l1 15h8l1-15 M10 10v7 M14 10v7',
  close: 'M6 12h12', focus: 'M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5 M9 12h6 M12 9v6',
};

function inkPaths(points: Point[], breaks: number[] = []) {
  return [0, ...breaks].map((start, i) => points.slice(start, breaks[i] ?? points.length));
}

function itemInk(item: WhiteboardItem): Point[][] {
  if (item.kind === 'stroke') return inkPaths(item.points || [], item.breaks);
  if (item.kind === 'rect') return [rectangleOutline(0, 0, item.width, item.height)];
  if (item.kind === 'ellipse') return [ellipseOutline(0, 0, item.width, item.height)];
  return [];
}

function packInk(paths: Point[][], limit: number) {
  const minimum = paths.reduce((sum, path) => sum + Math.min(2, path.length), 0);
  if (minimum > limit) return null;
  let extras = paths.reduce((sum, path) => sum + path.length, 0) - minimum;
  let available = Math.min(limit - minimum, extras);
  const points: Point[] = [], breaks: number[] = [];
  const round = (value: number) => Math.round(value * 100) / 100;
  for (const path of paths) {
    const fixed = Math.min(2, path.length), candidates = path.length - fixed;
    const extra = extras ? Math.floor(candidates * available / extras) : 0;
    const count = fixed + extra;
    available -= extra; extras -= candidates;
    if (points.length) breaks.push(points.length);
    for (let i = 0; i < count; i++) {
      const [x, y] = path[Math.round(i * (path.length - 1) / Math.max(1, count - 1))];
      points.push([round(x), round(y)]);
    }
  }
  return { points, breaks: breaks.length ? breaks : undefined };
}

// Flatten every pasted image to one frame, strip metadata and fit the transport limit.
async function prepareImage(file: File, doc: Document) {
  if (!/^image\/(png|jpe?g|webp|gif|avif|bmp)$/i.test(file.type)) throw new Error('请选择或粘贴一张普通图片。');
  if (file.size > 32 * 1024 * 1024) throw new Error('图片过大，请先裁剪再粘贴。');
  const bitmap = doc.createElement('img');
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      bitmap.onload = () => resolve(); bitmap.onerror = () => reject(new Error('这张图片无法读取。')); bitmap.src = url;
    });
    if (!bitmap.naturalWidth || !bitmap.naturalHeight) throw new Error('这张图片无法读取。');
    const ratio = Math.min(1, 2048 / Math.max(bitmap.naturalWidth, bitmap.naturalHeight));
    const canvas = doc.createElement('canvas');
    let blob: Blob | null = null;
    let scale = ratio;
    while (!blob) {
      canvas.width = Math.max(1, Math.round(bitmap.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(bitmap.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('浏览器暂时无法处理这张图片。');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const encode = (mime: string, quality?: number) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, quality));
      blob = await encode('image/png');
      if (!blob || blob.size > imageLimit) blob = await encode('image/webp', 0.85);
      if (blob && blob.size <= imageLimit) break;
      if (Math.max(canvas.width, canvas.height) <= 96) throw new Error('图片无法压缩，请换一张图片试试。');
      blob = null; scale *= 0.7;
    }
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('读取图片失败，请重试。')); reader.readAsDataURL(blob!);
    });
    return { width: bitmap.naturalWidth, height: bitmap.naturalHeight, data };
  } finally { URL.revokeObjectURL(url); }
}

export function createWhiteboardEditor(actions: BoardActions, doc: Document = document) {
  const win = doc.defaultView!;
  const namespace = 'http://www.w3.org/2000/svg';
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, name: string, label = '') => {
    const el = doc.createElement(tag); el.className = name; el.textContent = label; return el;
  };
  const svg = <K extends keyof SVGElementTagNameMap>(tag: K) => doc.createElementNS(namespace, tag);
  const icon = (key: keyof typeof icons) => {
    const node = svg('svg'); node.setAttribute('viewBox', '0 0 24 24'); node.setAttribute('aria-hidden', 'true');
    const p = svg('path'); p.setAttribute('d', icons[key]); node.append(p); return node;
  };
  const button = (key: keyof typeof icons, label: string, fn: () => void) => {
    const b = make('button', 'obo-board__button'); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
    b.append(icon(key)); b.addEventListener('click', fn); return b;
  };
  const modal = actions.companion ? make('dialog', 'obo-board obo-board--companion') : null;
  const element = modal || make('section', 'obo-board'); element.hidden = true;
  if (modal) {
    modal.setAttribute('closedby', 'none');
    modal.addEventListener('cancel', event => event.preventDefault());
  }
  element.dataset.liveSharePrivate = ''; element.dataset.liveShareUi = ''; element.dataset.whiteboard = '';
  element.setAttribute('role', 'dialog'); element.setAttribute('aria-label', actions.personal ? '个人演示板' : '协作演示板');
  const header = make('div', 'obo-board__header');
  const drag = make('div', 'obo-board__handle');
  if (!actions.companion) {
    drag.tabIndex = 0; drag.dataset.boardDrag = '';
    drag.setAttribute('aria-label', '移动演示板窗口'); drag.title = '拖动窗口，或使用方向键移动';
  }
  const mark = make('span', 'obo-board__mark'); mark.append(icon('board'));
  const title = actions.personal ? '个人演示板' : actions.companion ? '课堂演示板' : '演示板';
  drag.append(mark, make('strong', 'obo-board__title', title));
  const status = make('span', 'obo-board__status'); status.setAttribute('role', 'status');
  const closeButton = button('close', actions.companion ? '退出手写板' : '收起演示板', () => { close(); actions.onClose?.(); });
  header.append(drag, status, closeButton);
  const toolbar = make('div', 'obo-board__toolbar'); toolbar.setAttribute('role', 'group'); toolbar.setAttribute('aria-label', '演示板工具');
  const tools = new Map<Tool, HTMLButtonElement>();
  let tool: Tool = 'select'; let color = colors[0][1];
  for (const [key, label] of Object.entries({ select: '选择', stroke: '画笔', eraser: '橡皮擦', rect: '矩形', ellipse: '椭圆', text: '文字' })) {
    const t = key as Tool; const b = button(t, label, () => choose(t)); b.dataset.boardTool = t; tools.set(t, b); toolbar.append(b);
  }
  const fileInput = make('input', ''); fileInput.type = 'file'; fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/bmp'; fileInput.hidden = true;
  let imageGeneration = 0;
  let pickerGeneration = 0;
  const fileButton = button('image', '插入图片', () => {
    pickerGeneration = imageGeneration;
    fileInput.click();
  }); toolbar.append(fileButton);
  const palette = make('div', 'obo-board__palette'); palette.setAttribute('role', 'group'); palette.setAttribute('aria-label', '线条和文字颜色');
  for (const [label, value] of colors) {
    const b = make('button', 'obo-board__swatch'); b.type = 'button'; b.style.setProperty('--ink', value);
    b.title = label; b.setAttribute('aria-label', label); b.setAttribute('aria-pressed', String(color === value));
    b.addEventListener('click', () => {
      color = value; for (const child of Array.from(palette.children)) child.setAttribute('aria-pressed', String(child === b));
      surface.focus({ preventScroll: true });
    }); palette.append(b);
  }
  const deleteButton = button('remove', '删除选中内容', removeSelected); toolbar.append(palette, deleteButton);
  let studentCanEdit = true;
  const editPermission = actions.onStudentEditingChange ? make('button', 'obo-board__permission', '允许学员编辑') : null;
  if (editPermission) {
    editPermission.type = 'button'; editPermission.setAttribute('role', 'switch');
    editPermission.title = '关闭后，学员只能跟随老师观看，不能编辑、滚动、移动或收起演示板';
    editPermission.setAttribute('aria-checked', 'true');
    editPermission.addEventListener('click', () => actions.onStudentEditingChange?.(!studentCanEdit));
    toolbar.append(editPermission);
  }
  const surface = make('div', 'obo-board__surface'); surface.dataset.boardSurface = ''; surface.tabIndex = 0;
  surface.setAttribute('aria-label', '演示板，上下滚动可延伸');
  const world = make('div', 'obo-board__world'); surface.append(world);
  const footer = make('div', 'obo-board__footer');
  const help = make('span', 'obo-board__help', actions.companion ? '笔尖原地轻点两下切换画笔与橡皮擦 · 用「选择」拖动画布' : '按住右键画线 · 上下滚动可延伸 · 可直接粘贴图片');
  const editingHelp = help.textContent;
  const locate = button('focus', '定位最近内容', () => {
    const item = (lastEdited && items.get(lastEdited)) || activeItem();
    panTo(item ? item.y + item.height / 2 - surface.clientHeight / zoom / 2 : 0, true);
    surface.focus({ preventScroll: true });
  }); locate.append(make('span', '', '定位内容')); footer.append(help, locate);
  element.append(header, toolbar, surface, footer, fileInput);
  let items = new Map<string, WhiteboardItem>();
  const nodes = new Map<string, HTMLElement>();
  const previews = new Map<string, { node: HTMLElement; timeout: number }>();
  let selected = ''; let lastEdited = ''; let zoom = 1; let top = 0; let editable = true; let destroyed = false;
  let locked = false;
  let typing: { node: HTMLTextAreaElement; item: WhiteboardItem } | null = null;
  let draft: HTMLElement | null = null; let previousFocus: HTMLElement | null = null;
  let leftRatio = 0.5; let topRatio = 0.4;
  let positionDrag: { id: number, x: number, y: number, left: number, top: number } | null = null;
  type Erasure = { source: WhiteboardItem; paths: Point[][]; node?: HTMLElement; needsPaint: boolean; needsSend: boolean; sentAt?: number };
  type Gesture = { id: number; kind: 'pan' | 'move' | 'resize' | 'draw' | 'erase'; start: Point; screenY: number; originalTop: number;
    item?: WhiteboardItem; points: Point[]; last: Point; client: Point; moved: boolean; erasures?: Map<string, Erasure>;
    quickInk?: boolean; erasePreviewAt?: number;
    tapStart?: Point; downAt: number };
  let gesture: Gesture | null = null; let frame = 0;
  let eraserHeartbeat = 0;
  let usingPencil = false;
  let pendingTap: { client: Point; at: number; timer: number; commit(): void } | null = null;
  let composing = false, importingImages = 0;
  const idleWaiters = new Set<() => void>();
  function isBusy() { return !!gesture || composing || importingImages > 0; }
  function notifyIdle() {
    if (!destroyed && isBusy()) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }
  function whenIdle(): Promise<void> {
    return !isBusy() || destroyed ? Promise.resolve() : new Promise(resolve => idleWaiters.add(resolve));
  }
  function finishTap(save = true) {
    if (!pendingTap) return;
    const tap = pendingTap; pendingTap = null;
    win.clearTimeout(tap.timer);
    if (save) tap.commit();
  }
  const activeItem = () => selected ? items.get(selected) : undefined;
  const id = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), x => x.toString(16).padStart(8, '0')).join('');
  const coord = (v: number) => Math.round(clamp(v, -yLimit, yLimit));
  const worldPoint = (clientX: number, clientY: number): Point => {
    const box = surface.getBoundingClientRect();
    return [Math.round(clamp((clientX - box.left) / zoom, 0, worldWidth)), coord(top + (clientY - box.top) / zoom)];
  };
  function layout() {
    if (destroyed || element.hidden) return;
    const v = win.visualViewport; const width = v?.width || win.innerWidth; const height = v?.height || win.innerHeight;
    if (modal) {
      Object.assign(element.style, { top: `${v?.offsetTop || 0}px`, left: `${v?.offsetLeft || 0}px`,
        width: `${width}px`, height: `${height}px` });
    } else {
      element.style.left = `${(v?.offsetLeft || 0) + 8 + leftRatio * Math.max(0, width - element.offsetWidth - 16)}px`;
      element.style.top = `${(v?.offsetTop || 0) + 8 + topRatio * Math.max(0, height - element.offsetHeight - 16)}px`;
    }
    zoom = Math.max(0.1, surface.clientWidth / worldWidth); panTo(top);
  }
  function position(left: number, vertical: number) {
    const v = win.visualViewport;
    leftRatio = clamp((left - (v?.offsetLeft || 0) - 8) / Math.max(1, (v?.width || win.innerWidth) - element.offsetWidth - 16), 0, 1);
    topRatio = clamp((vertical - (v?.offsetTop || 0) - 8) / Math.max(1, (v?.height || win.innerHeight) - element.offsetHeight - 16), 0, 1);
    layout();
  }
  function panTo(y: number, notify = false) {
    if (locked && notify) return;
    const previous = top;
    top = clamp(y, -yLimit, yLimit);
    world.style.transform = `scale(${zoom}) translateY(${-top}px)`;
    const grid = 24 * zoom; surface.style.backgroundSize = `${grid}px ${grid}px`;
    surface.style.backgroundPosition = `0 ${-(top * zoom) % grid}px`;
    if (notify && previous !== top) actions.onViewport?.(top);
  }
  function setViewport(y: number) {
    if (destroyed || !Number.isFinite(y)) return;
    panTo(y);
    if (gesture?.kind === 'pan') {
      gesture.originalTop = top;
      gesture.screenY = gesture.client[1];
    }
  }
  function choose(next: Tool) {
    finishTap(); finishText(); cancelGesture(); tool = next;
    for (const [key, b] of tools) b.setAttribute('aria-pressed', String(key === tool));
    surface.dataset.tool = next; if (next !== 'select') select('');
    if (!element.hidden) surface.focus({ preventScroll: true });
  }
  function select(key: string) {
    nodes.get(selected)?.classList.remove('is-selected'); selected = key;
    nodes.get(selected)?.classList.add('is-selected'); deleteButton.disabled = !editable || !activeItem();
  }
  function removeSelected() {
    if (!editable || !activeItem()) return;
    if (submit(() => actions.onRemove(selected))) select('');
    surface.focus({ preventScroll: true });
  }
  function submit(write: () => void) {
    try { write(); return true; } catch (err) {
      setStatus(err instanceof Error ? err.message : '暂时无法保存，请稍后重试。');
      return false;
    }
  }
  function styleBox(n: HTMLElement, item: WhiteboardItem | WhiteboardPreview) {
    n.style.left = `${item.x}px`; n.style.top = `${item.y}px`; n.style.width = `${Math.max(1, item.width)}px`;
    n.style.height = `${Math.max(1, item.height)}px`; n.style.color = item.color || colors[0][1];
  }
  function inkTag(item: WhiteboardItem | WhiteboardPreview) {
    return item.kind === 'stroke' ? (item.breaks?.length ? 'path' : 'polyline') : item.kind;
  }
  function updateInk(node: Element, item: WhiteboardItem | WhiteboardPreview) {
    if (item.kind === 'text') { node.textContent = item.text || ''; return; }
    if (item.kind === 'stroke') {
      const points = item.points || [];
      const withDot = (path: Point[]) => path.length === 1 ? [...path, [path[0][0] + 0.1, path[0][1]]] : path;
      if (item.breaks?.length) {
        node.setAttribute('d', inkPaths(points, item.breaks).map(path => `M${withDot(path).join(' L')}`).join(' '));
      } else node.setAttribute('points', withDot(points).join(' '));
      return;
    }
    const w = Math.max(1, item.width);
    const h = Math.max(1, item.height);
    if (item.kind === 'rect') {
      node.setAttribute('width', `${w}`); node.setAttribute('height', `${h}`);
    } else {
      node.setAttribute('cx', `${w / 2}`); node.setAttribute('cy', `${h / 2}`);
      node.setAttribute('rx', `${w / 2}`); node.setAttribute('ry', `${h / 2}`);
    }
  }
  function paint(item: WhiteboardItem) {
    const n = make('div', 'obo-board__item'); n.dataset.boardItem = item.id; n.dataset.kind = item.kind; styleBox(n, item);
    if (item.kind === 'text') n.append(make('div', 'obo-board__text', item.text));
    else if (item.kind === 'image') {
      const src = actions.imageUrl(item.imageId!);
      if (src) { const img = make('img', ''); img.alt = '演示板图片'; img.draggable = false; img.src = src; n.append(img); }
      else n.append(make('span', 'obo-board__loading', '加载图片…'));
      const handle = make('span', 'obo-board__resize'); handle.dataset.boardResize = ''; handle.title = '拖动调整图片大小'; n.append(handle);
    } else {
      const drawing = svg('svg'); drawing.setAttribute('aria-hidden', 'true');
      const shape = svg(inkTag(item));
      updateInk(shape, item);
      drawing.append(shape);
      n.append(drawing);
    }
    return n;
  }
  function clearPreview(key: string) {
    const old = previews.get(key);
    if (!old) return;
    win.clearTimeout(old.timeout);
    old.node.remove(); previews.delete(key);
    nodes.get(key)?.classList.remove('has-remote-preview');
  }
  function clearPreviews() {
    for (const key of previews.keys()) clearPreview(key);
  }
  function strokeBox(points: Point[]) {
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, width: Math.max(1, Math.max(...xs) - x), height: Math.max(1, Math.max(...ys) - y),
      points: points.map(([px, py]): Point => [px - x, py - y]) };
  }
  function setPreview(key: string, item: WhiteboardPreview | null) {
    if (!item) { clearPreview(key); return; }
    const current = items.get(key);
    if (destroyed || element.hidden || gesture?.erasures?.has(key) || gesture?.item?.id === key || typing?.item.id === key) return;
    if (item.editBase !== undefined) {
      if (!current || current.version !== item.editBase) return;
    } else if ((item.kind === 'stroke' && !item.points?.length) || (item.kind !== 'text' && current)) return;
    const old = previews.get(key);
    let node = old?.node;
    if (node?.dataset.kind === item.kind) {
      styleBox(node, item);
      const content = node.firstElementChild!;
      if (item.kind === 'text') updateInk(content, item);
      else {
        const tag = inkTag(item);
        if (content.firstElementChild?.localName !== tag) content.replaceChildren(svg(tag));
        updateInk(content.firstElementChild!, item);
      }
    } else {
      if (old) clearPreview(key);
      node = paint({ id: key, ...item });
      delete node.dataset.boardItem;
      node.dataset.boardPreview = key; node.classList.add('is-preview');
      world.append(node);
    }
    if (old) win.clearTimeout(old.timeout);
    nodes.get(key)?.classList.add('has-remote-preview');
    previews.set(key, { node, timeout: win.setTimeout(() => clearPreview(key), previewExpiry) });
  }
  let offeredPreview: { id: string, item: WhiteboardPreview } | null = null;
  let sentPreview = '';
  let previewTimer = 0;
  let previewAt = -Infinity;
  function flushPreview() {
    win.clearTimeout(previewTimer);
    previewTimer = 0;
    if (!offeredPreview || !editable || !actions.onPreview) return;
    const { id: key, item } = offeredPreview;
    previewAt = win.performance.now();
    sentPreview = key;
    actions.onPreview(key, item);
    previewTimer = win.setTimeout(flushPreview, previewHeartbeat);
  }
  function offerPreview(item: WhiteboardItem) {
    if (!actions.onPreview || item.kind === 'image') return;
    const { id: key, kind, x, y, width, height, color: ink, text, points } = item;
    const sampled = points && points.length > previewPointLimit
      ? Array.from({ length: previewPointLimit }, (_, i) => points[Math.round(i * (points.length - 1) / (previewPointLimit - 1))])
      : points;
    offeredPreview = {
      id: key,
      item: {
        kind, x, y, width, height, color: ink || colors[0][1],
        ...(sampled && { points: sampled }), ...(text !== undefined && { text: text.slice(0, 4000) }),
      },
    };
    const delay = previewInterval - (win.performance.now() - previewAt);
    if (sentPreview !== key || delay <= 0) flushPreview();
    else {
      win.clearTimeout(previewTimer);
      previewTimer = win.setTimeout(flushPreview, delay);
    }
  }
  function endPreview(key: string, keepUntilCommit = false) {
    if (offeredPreview?.id === key) {
      win.clearTimeout(previewTimer);
      previewTimer = 0;
      offeredPreview = null;
    }
    if (sentPreview !== key) return;
    sentPreview = '';
    if (!keepUntilCommit) actions.onPreview?.(key, null);
  }
  function setItems(next: WhiteboardItem[]) {
    if (destroyed) return;
    const seen = new Map(next.map(i => [i.id, i]));
    for (const [key, n] of nodes) {
      if (!seen.has(key)) { n.remove(); nodes.delete(key); }
    }
    for (const i of next) {
      const previous = items.get(i.id); const old = nodes.get(i.id);
      // Reconcile image placeholders when a separately requested bitmap arrives.
      const imageReady = i.kind === 'image' && old && !old.querySelector('img') && actions.imageUrl(i.imageId!);
      if (old && !imageReady && (previous === i || (i.version !== undefined && previous?.version === i.version && JSON.stringify(previous) === JSON.stringify(i)))) continue;
      const node = paint(i); if (i.id === selected) node.classList.add('is-selected');
      if (previews.has(i.id)) node.classList.add('has-remote-preview');
      const erasure = gesture?.erasures?.get(i.id);
      if (erasure && !gesture?.tapStart && matchesErasure(erasure, i)) node.classList.add('is-erasing');
      if (typing?.item.id === i.id || gesture?.item?.id === i.id) node.hidden = true;
      if (old) old.replaceWith(node); else world.append(node); nodes.set(i.id, node);
      if (!imageReady) lastEdited = i.id;
    }
    items = seen; if (selected && !seen.has(selected)) select(''); else deleteButton.disabled = !editable || !activeItem();
    if (typing && !seen.has(typing.item.id) && typing.item.version !== undefined) finishText(false);
  }
  function startText(item: WhiteboardItem) {
    if (!editable) return;
    finishText();
    if (typing) return;
    clearPreview(item.id); select(item.id); nodes.get(item.id)?.setAttribute('hidden', '');
    const node = make('textarea', 'obo-board__input'); node.setAttribute('aria-label', '演示板文字');
    node.placeholder = '输入文字'; node.maxLength = 4000; node.value = item.text || ''; styleBox(node, item);
    typing = { node, item }; world.append(node);
    const resize = () => {
      node.style.height = '36px';
      const height = Math.max(36, node.scrollHeight + 2);
      node.style.height = `${height}px`;
      return height;
    };
    const update = () => {
      if (typing?.node === node && editable) offerPreview({ ...item, text: node.value, height: resize() });
    };
    resize(); node.addEventListener('input', update);
    node.addEventListener('compositionstart', () => { if (typing?.node === node) composing = true; });
    node.addEventListener('compositionend', () => {
      if (typing?.node !== node) return;
      composing = false;
      update();
      notifyIdle();
    });
    node.addEventListener('blur', () => { if (typing?.node === node) finishText(); });
    node.addEventListener('keydown', ev => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey))) {
        ev.preventDefault(); ev.stopPropagation(); finishText(ev.key !== 'Escape'); surface.focus({ preventScroll: true });
      }
    }); node.focus({ preventScroll: true });
  }
  function finishText(save = true) {
    if (!typing) return;
    if (save && !editable) return;
    const { node, item } = typing;
    const height = Math.max(36, node.scrollHeight + 2); const text = node.value;
    const editing = typing;
    typing = null;
    let committed = false;
    if (save && text !== (item.text || '')) {
      if (text.trim()) committed = submit(() => actions.onEdit({ ...item, text, height }));
      else if (items.has(item.id)) committed = submit(() => actions.onRemove(item.id));
      if (!committed && (text.trim() || items.has(item.id))) {
        typing = editing; endPreview(item.id); return;
      }
    }
    endPreview(item.id, committed);
    composing = false; node.remove(); nodes.get(item.id)?.removeAttribute('hidden'); notifyIdle();
  }
  function setStatus(message: string) {
    status.textContent = message;
    status.title = message;
  }
  async function insertImage(file: File) {
    if (!editable || element.hidden || destroyed) return;
    const generation = imageGeneration;
    finishText(); const center: Point = [worldWidth / 2, top + surface.clientHeight / (zoom * 2)];
    importingImages++;
    try {
      const raster = await prepareImage(file, doc);
      if (!editable || element.hidden || destroyed || generation !== imageGeneration) return;
      const scale = Math.min(1, 520 / raster.width, 400 / raster.height);
      const width = Math.max(1, Math.round(raster.width * scale)), height = Math.max(1, Math.round(raster.height * scale));
      const key = id(); choose('select');
      actions.onEdit({ id: key, imageId: key, kind: 'image', width, height, x: Math.round(center[0]-width/2), y: coord(center[1]-height/2) }, raster.data);
      select(key);
    } catch (err) {
      if (!destroyed && generation === imageGeneration) setStatus(err instanceof Error ? err.message : '插入图片失败，请重试。');
    } finally {
      importingImages--;
      notifyIdle();
    }
  }
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file && pickerGeneration === imageGeneration) void insertImage(file);
    fileInput.value = '';
  });
  element.addEventListener('paste', ev => {
    if (element.hidden || !editable || !ev.clipboardData) return;
    const copied = Array.from(ev.clipboardData.items || []).find(i => i.kind === 'file' && i.type.startsWith('image/'));
    const file = copied?.getAsFile() || Array.from(ev.clipboardData.files || []).find(f => f.type.startsWith('image/'));
    if (file) { ev.preventDefault(); ev.stopPropagation(); void insertImage(file); }
  });
  const selectedBox = (g: Gesture): WhiteboardItem => {
    const src = g.item!; const dx = g.last[0] - g.start[0]; const dy = g.last[1] - g.start[1];
    if (g.kind === 'move') return { ...src, x: clamp(src.x + dx, 0, Math.max(0, worldWidth - src.width)), y: coord(src.y + dy) };
    const width = clamp(Math.round(src.width + dx), Math.min(24, worldWidth-src.x), Math.max(1, worldWidth-src.x));
    return { ...src, width, height: Math.max(1, Math.min(100000, Math.round(width * src.height / src.width))) };
  };
  function drawBox(g: Gesture): WhiteboardItem {
    const item = g.item!;
    if (item.kind === 'stroke') return { ...item, ...strokeBox(g.points) };
    return { ...item, x: Math.min(g.start[0], g.last[0]), y: Math.min(g.start[1], g.last[1]),
      width: Math.max(1, Math.abs(g.start[0] - g.last[0])), height: Math.max(1, Math.abs(g.start[1] - g.last[1])) };
  }
  function preview() {
    if (!gesture || gesture.tapStart || gesture.kind === 'pan' || gesture.kind === 'erase') return;
    const item = gesture.kind === 'draw' ? drawBox(gesture) : selectedBox(gesture);
    if (draft && gesture.kind !== 'draw') { styleBox(draft, item); return; }
    const latest = paint(item); latest.classList.add('is-preview');
    if (draft) draft.replaceWith(latest); else world.append(latest); draft = latest;
    if (gesture.kind === 'draw' && (gesture.moved || item.kind === 'stroke')) offerPreview(item);
  }
  function matchesErasure(erasure: Erasure, current?: WhiteboardItem) {
    return current === erasure.source || (erasure.source.version !== undefined && current?.version === erasure.source.version);
  }
  function erasedInk(g: Gesture, from: Point, radius: number) {
    const left = Math.min(from[0], g.last[0]) - radius, right = Math.max(from[0], g.last[0]) + radius;
    const topEdge = Math.min(from[1], g.last[1]) - radius, bottom = Math.max(from[1], g.last[1]) + radius;
    for (const i of items.values()) {
      if (i.kind === 'image' || i.kind === 'text' || i.x > right || i.x+i.width < left || i.y > bottom || i.y+i.height < topEdge) continue;
      const old = g.erasures!.get(i.id);
      if (old && !matchesErasure(old, i)) continue;
      const paths = clipInk(old?.paths ?? itemInk(i), [from[0]-i.x, from[1]-i.y], [g.last[0]-i.x, g.last[1]-i.y], radius);
      if (!paths) continue;
      if (old) { old.paths = paths; old.needsPaint = true; old.needsSend = true; }
      else g.erasures!.set(i.id, { source: i, paths, needsPaint: true, needsSend: true });
    }
  }
  function drawErasures(g: Gesture) {
    if (!g.erasures || g.tapStart) return false;
    const now = win.performance.now();
    let toSend: Erasure | undefined;
    for (const [key, erasure] of g.erasures) {
      if (!matchesErasure(erasure, items.get(key))) {
        clearErasure(erasure, false); g.erasures.delete(key); continue;
      }
      if (erasure.needsPaint) {
        // The overlay keeps the original item in state until the edit is committed.
        const ink = packInk(erasure.paths, erasure.paths.length > 1 ? 4096 : 2048);
        if (ink) {
          if (erasure.node) erasure.node.remove();
          if (ink.points.length) {
            erasure.node = paint({ ...erasure.source, ...ink, kind: 'stroke' });
            delete erasure.node.dataset.boardItem;
            erasure.node.classList.add('is-preview'); world.append(erasure.node);
          }
          nodes.get(key)?.classList.add('is-erasing');
        }
        erasure.needsPaint = false;
      }
      if (erasure.sentAt !== undefined && now - erasure.sentAt >= previewHeartbeat) erasure.needsSend = true;
      if (!toSend && erasure.needsSend && erasure.source.version && actions.onPreview) toSend = erasure;
    }
    if (!toSend) return false;
    if (now - (g.erasePreviewAt ?? -Infinity) >= 42) {
      const { id: key, version, x, y, width, height, color: inkColor } = toSend.source;
      const ink = packInk(toSend.paths, 256);
      if (ink) {
        actions.onPreview?.(key, { kind: 'stroke', ...ink, editBase: version, x, y, width, height, color: inkColor });
        toSend.sentAt = now;
      } else if (toSend.sentAt !== undefined) {
        actions.onPreview?.(key, null);
        toSend.sentAt = undefined;
      }
      toSend.needsSend = false;
      g.erasePreviewAt = now;
    }
    return [...g.erasures.values()].some(erasure => erasure.needsSend && erasure.source.version);
  }
  function clearErasure(erasure: Erasure, keepPreview: boolean) {
    erasure.node?.remove(); erasure.node = undefined;
    nodes.get(erasure.source.id)?.classList.remove('is-erasing');
    if (erasure.sentAt !== undefined && !keepPreview) actions.onPreview?.(erasure.source.id, null);
  }
  function saveErasures(erasures?: Map<string, Erasure>) {
    for (const [key, erasure] of erasures || []) {
      if (!matchesErasure(erasure, items.get(key))) { clearErasure(erasure, false); continue; }
      const ink = packInk(erasure.paths, erasure.paths.length > 1 ? 4096 : 2048);
      const saved = submit(() => {
        if (!ink) throw new Error('这段笔迹较复杂，请分次擦除。');
        if (ink.points.length) actions.onEdit({ ...erasure.source, ...ink, kind: 'stroke' });
        else actions.onRemove(key);
      });
      if (!saved) clearErasure(erasure, false);
    }
  }
  function track(client: Point) {
    const g = gesture; if (!g) return;
    g.client = client;
    if (g.kind === 'pan') { panTo(g.originalTop - (client[1] - g.screenY)/zoom, true); return; }
    if (g.tapStart && Math.hypot(client[0] - g.tapStart[0], client[1] - g.tapStart[1]) > tapSlop) {
      g.tapStart = undefined;
      finishTap(); // A following stroke must not swallow a preceding dot.
    }
    const previous = g.last;
    g.last = worldPoint(...client);
    if (Math.abs(g.last[0] - g.start[0]) + Math.abs(g.last[1] - g.start[1]) >= 3) g.moved = true;
    if (g.erasures) erasedInk(g, previous, 8 / zoom + 1.5);
    else if (g.item?.kind === 'stroke' && g.kind === 'draw') {
      const last = g.points[g.points.length-1];
      if (Math.abs(g.last[0] - last[0]) + Math.abs(g.last[1] - last[1]) >= 2) {
        if (g.points.length >= 2048) g.points = g.points.filter((_, idx) => idx % 2 === 0);
        g.points.push(g.last);
      }
    }
  }
  function nextFrame() {
    win.clearTimeout(eraserHeartbeat); eraserHeartbeat = 0;
    frame = 0; const g = gesture;
    if (!g || g.kind === 'pan') return;
    const bounds = surface.getBoundingClientRect(); const y = g.client[1];
    const speed = y < bounds.top + 18 ? -Math.min(12, (bounds.top+18-y)/2) : y > bounds.bottom-18 ? Math.min(12, (y-bounds.bottom+18)/2) : 0;
    if (speed && g.moved) { panTo(top + speed / zoom, true); track(g.client); }
    const moreErasures = drawErasures(g);
    if ((speed && g.moved) || moreErasures) frame = win.requestAnimationFrame(nextFrame);
    else if (g.erasures && !g.tapStart && [...g.erasures.values()].some(erasure => erasure.sentAt !== undefined)) {
      eraserHeartbeat = win.setTimeout(() => { if (!frame) frame = win.requestAnimationFrame(nextFrame); }, previewHeartbeat);
    }
    preview();
  }
  function cancelGesture(clearDraftPreview = true, keepErasurePreviews = false) {
    const g = gesture; gesture = null; win.cancelAnimationFrame(frame); frame = 0;
    win.clearTimeout(eraserHeartbeat); eraserHeartbeat = 0;
    if (g?.item) endPreview(g.item.id, !clearDraftPreview);
    draft?.remove(); draft = null; if (g?.item) nodes.get(g.item.id)?.removeAttribute('hidden');
    for (const erasure of g?.erasures?.values() || []) clearErasure(erasure, keepErasurePreviews);
    delete surface.dataset.quickInk;
    if (g && surface.hasPointerCapture(g.id)) surface.releasePointerCapture(g.id);
    notifyIdle();
  }
  surface.addEventListener('pointerdown', ev => {
    if (actions.companion && ev.pointerType === 'pen') {
      // A palm can land before the Pencil. Only commit the pen's stroke.
      if (!usingPencil) {
        if (gesture) cancelGesture();
        // A preceding palm tap must never count as the first half of a Pencil double tap.
        finishTap(false);
      }
      usingPencil = true;
    }
    const inkTool = tool === 'stroke' || tool === 'eraser';
    if (actions.companion && usingPencil && ev.pointerType === 'touch' && inkTool) return;
    const eraserEnd = ev.pointerType === 'pen' && (ev.button === 5 || (ev.buttons & 32) !== 0);
    const quickInk = ev.pointerType === 'mouse' && ev.button === 2 && editable;
    if (gesture || (ev.button !== 0 && !eraserEnd && !quickInk) || !ev.isPrimary || (ev.target === typing?.node && !quickInk)) return;
    const activeTool = quickInk ? 'stroke' : tool;
    const client: Point = [ev.clientX, ev.clientY];
    const tapStart = editable && inkTool && !eraserEnd
      && (ev.pointerType === 'pen' || (actions.companion && ev.pointerType === 'touch')) ? client : undefined;
    if (pendingTap) {
      if (tapStart && win.performance.now() - pendingTap.at <= doubleTapMs
        && Math.hypot(client[0] - pendingTap.client[0], client[1] - pendingTap.client[1]) <= 9) {
        win.clearTimeout(pendingTap.timer);
      } else finishTap();
    }
    const target = ev.target as Element; finishText(); surface.focus({ preventScroll: true });
    const p = worldPoint(ev.clientX, ev.clientY); const obj = target.closest<HTMLElement>('[data-board-item]');
    const item = obj && items.get(obj.dataset.boardItem!);
    if (editable && activeTool === 'text' && !eraserEnd) {
      const textItem = item?.kind === 'text' ? item : { id: id(), kind: 'text' as const, x: clamp(p[0], 0, worldWidth-300),
        y: p[1], width: 300, height: 36, color, text: '' };
      ev.preventDefault(); startText(textItem); return;
    }
    let kind: Gesture['kind'] = 'pan'; let source: WhiteboardItem | undefined;
    if (editable && (eraserEnd || activeTool === 'eraser')) kind = 'erase';
    else if (editable && activeTool === 'select' && item) { kind = target.closest('[data-board-resize]') ? 'resize' : 'move'; source = item; select(item.id); }
    else if (editable && (activeTool === 'stroke' || activeTool === 'rect' || activeTool === 'ellipse')) {
      kind = 'draw'; source = { id: id(), kind: activeTool, x: p[0], y: p[1], width: 1, height: 1, color };
    }
    else select('');
    gesture = { id: ev.pointerId, kind, start: p, screenY: ev.clientY, originalTop: top, item: source,
      points: [p], last: p, client, moved: false, tapStart, quickInk, downAt: win.performance.now(),
      erasures: kind === 'erase' ? new Map() : undefined };
    if (quickInk) surface.dataset.quickInk = '';
    ev.preventDefault(); surface.setPointerCapture(ev.pointerId);
    if (kind === 'draw') preview();
    if (kind === 'erase') { track(client); frame = win.requestAnimationFrame(nextFrame); }
  });
  surface.addEventListener('contextmenu', ev => { if (editable && ev.button === 2) ev.preventDefault(); });
  surface.addEventListener('pointermove', ev => {
    if (!gesture || gesture.id !== ev.pointerId) return;
    if (gesture.quickInk && !(ev.buttons & 2)) { finishGesture(ev); return; }
    if (ev.pointerType === 'pen' && (gesture.kind === 'erase' || (gesture.kind === 'draw' && gesture.item?.kind === 'stroke'))) {
      for (const sample of ev.getCoalescedEvents?.() || []) track([sample.clientX, sample.clientY]);
    }
    track([ev.clientX, ev.clientY]);
    if (gesture.moved && gesture.item) nodes.get(gesture.item.id)?.setAttribute('hidden', '');
    if ((gesture.moved || gesture.kind === 'draw' || gesture.kind === 'erase') && !frame) frame = win.requestAnimationFrame(nextFrame);
  });
  function finishGesture(ev: PointerEvent) {
    const g = gesture; if (!g || g.id !== ev.pointerId) return;
    track([ev.clientX, ev.clientY]);
    let result: WhiteboardItem | undefined;
    if (editable && g.kind === 'draw' && (g.moved || g.item?.kind === 'stroke')) result = drawBox(g);
    else if (editable && (g.kind === 'move' || g.kind === 'resize') && g.moved && items.has(g.item!.id)) result = selectedBox(g);
    cancelGesture(!result, editable);
    if (!editable) return;
    const commit = () => {
      if (result && !submit(() => actions.onEdit(result!)) && g.kind === 'draw') actions.onPreview?.(result.id, null);
      saveErasures(g.erasures);
    };
    const now = win.performance.now();
    if (g.tapStart && now - g.downAt <= 240) {
      if (pendingTap) {
        finishTap(false);
        choose(tool === 'eraser' ? 'stroke' : 'eraser');
      } else {
        pendingTap = { client: g.tapStart, at: now, commit, timer: win.setTimeout(() => { if (editable) finishTap(); }, doubleTapMs) };
      }
    } else { finishTap(); commit(); }
  }
  surface.addEventListener('pointerup', finishGesture);
  const pointerCancel = (ev: PointerEvent) => {
    if (gesture?.id === ev.pointerId) { cancelGesture(); finishTap(); }
  };
  surface.addEventListener('pointercancel', pointerCancel); surface.addEventListener('lostpointercapture', pointerCancel);
  surface.addEventListener('dblclick', ev => {
    if (!editable || tool !== 'select') return;
    const key = (ev.target as Element).closest<HTMLElement>('[data-board-item]')?.dataset.boardItem;
    const item = key && items.get(key); if (item && item.kind === 'text') startText(item);
  });
  surface.addEventListener('wheel', ev => {
    if (ev.ctrlKey || ev.target === typing?.node) return;
    ev.preventDefault(); ev.stopPropagation(); finishText();
    panTo(top + ev.deltaY * (ev.deltaMode === 1 ? 20 : ev.deltaMode === 2 ? surface.clientHeight : 1) / zoom, true);
  }, { passive: false });
  drag.addEventListener('pointerdown', ev => {
    if (actions.companion || ev.button !== 0 || !ev.isPrimary) return;
    const box = element.getBoundingClientRect(); positionDrag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, left: box.left, top: box.top };
    ev.preventDefault(); drag.setPointerCapture(ev.pointerId);
  });
  drag.addEventListener('pointermove', ev => {
    if (positionDrag?.id === ev.pointerId) position(positionDrag.left + ev.clientX-positionDrag.x, positionDrag.top + ev.clientY-positionDrag.y);
  });
  const endPos = () => { positionDrag = null; };
  drag.addEventListener('pointerup', endPos); drag.addEventListener('pointercancel', endPos); drag.addEventListener('lostpointercapture', endPos);
  element.addEventListener('keydown', ev => {
    if (ev.isComposing || ev.keyCode === 229 || ev.target === typing?.node || ev.defaultPrevented) return;
    const item = activeItem(); const step = ev.shiftKey ? 30 : 6;
    const direction = ({ ArrowUp: [0,-1], ArrowDown: [0,1], ArrowLeft: [-1,0], ArrowRight: [1,0] } as Record<string, Point>)[ev.key];
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (!modal) { close(); actions.onClose?.(); }
    }
    else if (ev.target === drag && direction) {
      ev.preventDefault(); const box = element.getBoundingClientRect(); position(box.left + direction[0]*step, box.top+direction[1]*step);
    } else if (ev.target === surface) {
      if ((ev.key === 'Delete' || ev.key === 'Backspace') && editable && item) { ev.preventDefault(); removeSelected(); }
      else if (ev.key === 'Enter' && editable && item?.kind === 'text') { ev.preventDefault(); startText(item); }
      else if (editable && item && direction) {
        ev.preventDefault(); submit(() => actions.onEdit({ ...item, x: clamp(item.x + direction[0]*step, 0, Math.max(0, worldWidth-item.width)), y: coord(item.y + direction[1]*step) }));
      } else if (ev.key === 'PageUp' || ev.key === 'PageDown' || direction?.[1]) {
        ev.preventDefault(); panTo(top + (direction ? direction[1]*42 : (ev.key === 'PageUp' ? -1 : 1)*surface.clientHeight*0.85) / zoom, true);
      }
    }
  });
  for (const name of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'pointermove', 'click', 'dblclick', 'contextmenu', 'paste']) {
    element.addEventListener(name, ev => ev.stopPropagation());
  }
  function setStudentCanEdit(allowed: boolean) {
    studentCanEdit = allowed; editPermission?.setAttribute('aria-checked', String(allowed));
  }
  // A temporary loss of write access during reconnection still allows local
  // navigation. Only a teacher lock disables presentation controls as well.
  function setEditable(allowed: boolean, lockView = !allowed && locked) {
    const value = allowed && !lockView;
    const restoring = value && !editable;
    if (locked !== lockView) {
      locked = lockView;
      if (locked) {
        element.dataset.boardLocked = 'true';
        imageGeneration++;
        fileInput.value = '';
        const moving = positionDrag; positionDrag = null;
        if (moving && drag.hasPointerCapture?.(moving.id)) drag.releasePointerCapture(moving.id);
        finishTap(false);
        finishText(false);
        cancelGesture();
        select('');
      } else delete element.dataset.boardLocked;
      closeButton.disabled = locate.disabled = locked;
      if (!actions.companion) {
        drag.tabIndex = locked ? -1 : 0;
        drag.title = locked ? '' : '拖动窗口，或使用方向键移动';
        drag.setAttribute('aria-disabled', String(locked));
      }
      surface.tabIndex = locked ? -1 : 0;
      surface.setAttribute('aria-label', locked ? '演示板，正在跟随老师' : '演示板，上下滚动可延伸');
      help.textContent = locked ? '正在跟随老师演示' : editingHelp;
    }
    if (!value && gesture && gesture.kind !== 'pan') cancelGesture();
    if (!value && typing) endPreview(typing.item.id);
    if (typing) typing.node.readOnly = !value;
    editable = value;
    element.dataset.readonly = String(!value);
    fileButton.disabled = fileInput.disabled = !value;
    for (const [key, b] of tools) b.disabled = locked || (!value && key !== 'select');
    for (const b of Array.from(palette.querySelectorAll('button'))) b.disabled = !value;
    deleteButton.disabled = !value || !activeItem();
    if (value && pendingTap && !gesture && win.performance.now() - pendingTap.at >= doubleTapMs) finishTap();
    if (restoring && !element.hidden && typing && typing.node.value !== (typing.item.text || '')) {
      offerPreview({ ...typing.item, text: typing.node.value, height: Math.max(36, typing.node.scrollHeight + 2) });
    }
  }
  // Capture local input before any tool/drag handlers. The board still receives
  // remote open, close, viewport and preview updates through its public API.
  const blockLockedInput = (event: Event) => {
    if (!locked && !element.inert) return;
    if (event.type === 'keydown' && (event as KeyboardEvent).key === 'Tab') return;
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const name of ['pointerdown', 'pointermove', 'pointerup', 'click', 'dblclick', 'auxclick', 'contextmenu',
    'wheel', 'touchstart', 'touchmove', 'gesturestart', 'gesturechange', 'keydown', 'keyup', 'paste', 'dragstart', 'drop']) {
    element.addEventListener(name, blockLockedInput, { capture: true, passive: false });
  }
  function bringToFront() {
    const front = doc.querySelector<HTMLElement>('[data-whiteboard][data-board-front]');
    if (front === element) return;
    if (front) delete front.dataset.boardFront;
    element.dataset.boardFront = '';
  }
  element.addEventListener('pointerdown', bringToFront, true);
  function open() {
    if (destroyed) return;
    bringToFront();
    if (element.hidden) previousFocus = doc.activeElement as HTMLElement | null;
    element.hidden = false;
    if (modal && !modal.open) modal.showModal();
    layout(); (typing?.node || surface).focus({ preventScroll: true });
  }
  function close() {
    if (element.hidden) return;
    finishTap(); finishText(); cancelGesture(); positionDrag = null;
    if (typing) endPreview(typing.item.id);
    if (modal?.open) modal.close();
    element.hidden = true;
    clearPreviews();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true }); previousFocus = null;
  }
  win.addEventListener('resize', layout); win.visualViewport?.addEventListener('resize', layout); win.visualViewport?.addEventListener('scroll', layout);
  choose(actions.companion ? 'stroke' : 'select'); element.dataset.drawingBoundary = 'whiteboard';
  return { element, open, close, whenIdle, setItems, setPreview, clearPreviews, setViewport, setStatus, setEditable, setStudentCanEdit, destroy() {
    destroyed = true; finishTap(false); finishText(false); cancelGesture(); element.remove();
    win.removeEventListener('resize', layout); win.visualViewport?.removeEventListener('resize', layout); win.visualViewport?.removeEventListener('scroll', layout);
    items.clear(); nodes.clear();
    clearPreviews();
  } };
}

/** An assistant board lives in this teacher's tab, independently of any sharing connection. */
export function createPersonalWhiteboard(doc: Document, teacherUid: string, onClose?: () => void, options: { companion?: boolean } = {}) {
  type Entry = { item: WhiteboardItem; order: number; imageData?: string };
  const view = doc.defaultView!;
  const prefix = `onebyone.personal-board.v1:${encodeURIComponent(teacherUid)}:`;
  const entries = new Map<string, Entry>();
  let storage: Storage | undefined;
  let sequence = 0;
  let storageNotice = '';
  try {
    storage = view.sessionStorage;
    const restored: Entry[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(prefix)) continue;
      try {
        const row = JSON.parse(storage.getItem(key) || 'null') as Entry | null;
        if (!row?.item || key !== prefix + row.item.id || !Number.isSafeInteger(row.order)
          || !['stroke', 'rect', 'ellipse', 'text', 'image'].includes(row.item.kind)
          || (row.item.kind === 'stroke' && !Array.isArray(row.item.points))
          || (row.item.kind === 'image' && (row.item.imageId !== row.item.id
            || !/^data:image\/(png|webp);base64,/i.test(row.imageData || '')))) continue;
        restored.push(row);
      } catch { /* Other items in the board can still be restored. */ }
    }
    for (const entry of restored.sort((a, b) => a.order - b.order)) {
      entries.set(entry.item.id, entry);
      sequence = Math.max(sequence, entry.order);
    }
  } catch { storageNotice = '浏览器存储不可用，刷新后本页编辑会丢失'; }

  function update(id: string, entry?: Entry) {
    if (entry) entries.set(id, entry);
    else entries.delete(id);
    try {
      if (entry) storage?.setItem(prefix + id, JSON.stringify(entry));
      else storage?.removeItem(prefix + id);
    } catch { storageNotice = '浏览器未能保存全部修改，请保留当前页面'; }
    editor.setItems([...entries.values()].map(row => row.item));
    editor.setStatus(storageNotice);
  }
  const editor = createWhiteboardEditor({
    personal: true, companion: options.companion, onClose,
    imageUrl: id => entries.get(id)?.imageData || '',
    onRemove: id => update(id),
    onEdit(item, imageData) {
      const previous = entries.get(item.id);
      update(item.id, { item, order: previous?.order ?? ++sequence, imageData: imageData ?? previous?.imageData });
    },
  }, doc);
  editor.setItems([...entries.values()].map(row => row.item));
  editor.setStatus(storageNotice);
  doc.body.append(editor.element);
  view.addEventListener('pagehide', editor.close);
  return {
    element: editor.element, open: editor.open, close: editor.close, whenIdle: editor.whenIdle,
    destroy() {
      view.removeEventListener('pagehide', editor.close);
      editor.close();
      editor.destroy();
      entries.clear();
    },
  };
}
