import { permissionWalkthroughStyle } from './permission_walkthrough_style';

type PermissionKind = 'microphone' | 'camera';

function element<T extends keyof HTMLElementTagNameMap>(doc: Document, tag: T, cls: string, text = '') {
  const node = doc.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function installStyle(doc: Document) {
  if (doc.querySelector('style[data-permission-diagram-style]')) return;
  const style = doc.createElement('style');
  style.dataset.permissionDiagramStyle = '';
  style.textContent = permissionWalkthroughStyle;
  (doc.head || doc.documentElement).append(style);
}

function browserLayout(doc: Document) {
  const ua = doc.defaultView?.navigator.userAgent || '';
  if (/Android|iPhone|iPad|Mobile/i.test(ua)) return 'mobile';
  if (/Chrome\/|Chromium\/|Edg\//.test(ua)) return 'chromium';
  if (/Safari\//.test(ua) && !/Firefox\//.test(ua)) return 'safari';
  return 'other';
}

interface Step {
  title: string;
  detail: string;
  scene: 'device' | 'allow';
  target: string;
}

function stepsFor(doc: Document, kind: PermissionKind): Step[] {
  const layout = browserLayout(doc);
  const chrome = layout === 'chromium';
  const device = kind === 'microphone' ? '麦克风' : '摄像头';
  return [
    { scene: 'device', title: chrome ? '找地址栏旁的提示' : '找到设备权限提示',
      target: chrome ? `使用${device}？` : device,
      detail: chrome ? `如果提示收起来了，点地址栏旁的${device}图标。弹窗已展开就看下一步。` : `看到浏览器询问能否使用${device}时，确认上面写的是课堂网站。` },
    { scene: 'allow', title: chrome ? '点「仅此一次」' : '点「允许」', target: chrome ? '仅此一次' : '允许',
      detail: chrome ? '也可以选「在访问期间允许」。按钮亮起后再点。' : '想在这节课使用设备时，点弹窗里的允许按钮。' },
  ];
}

function drawStep(doc: Document, step: Step, kind: PermissionKind) {
  const drawing = element(doc, 'div', 'pg-scene pg-scene--' + step.scene);
  drawing.setAttribute('aria-hidden', 'true');
  const surface = element(doc, 'div', 'pg-surface');
  const point = element(doc, 'span', 'pg-target', step.target);
  const finger = element(doc, 'span', 'pg-finger', '☝️');
  finger.dataset.permissionPointer = '';
  if (step.scene === 'device') {
    const icon = element(doc, 'span', 'pg-device-icon', kind === 'camera' ? '📷' : '🎙️');
    point.prepend(icon);
    surface.append(point, element(doc, 'span', 'pg-address', 'onebyone.run'));
  } else {
    const previous = step.target === '仅此一次' ? '在访问期间允许' : '不允许';
    surface.append(element(doc, 'span', 'pg-muted', previous), point);
  }
  point.append(finger);
  drawing.append(surface);
  return drawing;
}

export function renderPermissionSteps(doc: Document, kind: PermissionKind): HTMLElement {
  installStyle(doc);
  const list = element(doc, 'ol', 'pg-steps');
  list.dataset.permissionSteps = kind;
  for (const [i, step] of stepsFor(doc, kind).entries()) {
    const item = element(doc, 'li', 'pg-step');
    item.dataset.permissionStep = String(i + 1);
    const heading = element(doc, 'div', 'pg-step-head');
    const number = element(doc, 'span', 'pg-number', String(i + 1));
    number.setAttribute('aria-hidden', 'true');
    heading.append(number, element(doc, 'strong', 'pg-step-title', step.title));
    item.append(heading, drawStep(doc, step, kind), element(doc, 'p', 'pg-instruction', step.detail));
    list.append(item);
  }
  return list;
}
