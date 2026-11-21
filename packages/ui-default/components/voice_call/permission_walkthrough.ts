import { permissionWalkthroughStyle } from './permission_walkthrough_style';

export type PermissionKind = 'screen' | 'microphone' | 'camera';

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
  scene: 'tabs' | 'screen' | 'share' | 'device' | 'allow';
  target: string;
}

function stepsFor(doc: Document, kind: PermissionKind): Step[] {
  const layout = browserLayout(doc);
  const chrome = layout === 'chromium';
  if (kind === 'screen') return [
    { scene: 'tabs', target: chrome ? '整个屏幕' : '屏幕',
      title: chrome ? '选「整个屏幕」' : '找屏幕共享选项',
      detail: chrome ? '在选屏窗口上方点这一栏。已经选中就看下一步。' : '在浏览器或系统给出的选项里，选择共享屏幕。' },
    { scene: 'screen', target: '屏幕预览', title: '点做题的那块屏幕',
      detail: chrome ? '点一下小画面。有多块屏幕时，选打开题目的那块。' : '如果出现多个画面，选打开题目的那块屏幕。' },
    { scene: 'share', target: chrome ? '分享' : '共享', title: chrome ? '点右下角「分享」' : '确认共享',
      detail: chrome ? '选好小画面，等「分享」按钮亮起后再点。' : '按系统提示点「共享」「分享」或「允许」。' },
  ];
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
  if (step.scene === 'tabs') {
    surface.append(element(doc, 'span', 'pg-muted', '窗口'), point);
  } else if (step.scene === 'screen') {
    const desktop = element(doc, 'span', 'pg-desktop');
    const frame = element(doc, 'span', 'pg-monitor');
    frame.append(desktop);
    point.prepend(frame);
    surface.append(point);
  } else if (step.scene === 'device') {
    const icon = element(doc, 'span', 'pg-device-icon', kind === 'camera' ? '📷' : '🎙️');
    point.prepend(icon);
    surface.append(point, element(doc, 'span', 'pg-address', 'onebyone.run'));
  } else {
    const previous = step.scene === 'share' ? '取消' : (step.target === '仅此一次' ? '在访问期间允许' : '不允许');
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

function previewDevices(doc: Document) {
  const details = element(doc, 'details', 'pg-preview');
  details.dataset.permissionPreview = '';
  details.append(element(doc, 'summary', '', '接下来如果询问麦克风或摄像头，该点哪里？'));
  for (const kind of ['microphone', 'camera'] as const) {
    const section = element(doc, 'section', 'pg-preview-device');
    section.append(element(doc, 'h3', '', kind === 'camera' ? '摄像头' : '麦克风'), renderPermissionSteps(doc, kind));
    details.append(section);
    const permissions = doc.defaultView?.navigator.permissions;
    // Some browsers expose Permissions but reject device queries.
    if (permissions) Promise.resolve().then(() => permissions.query({ name: kind as PermissionName })).then((status) => {
      if (status.state !== 'granted') return;
      section.remove();
      if (!details.querySelector('section')) details.hidden = true;
    }).catch(() => {});
  }
  return details;
}

interface WalkthroughOptions {
  onConfirm(): void;
  onSkip(): void;
  previewLessonDevices?: boolean;
  keepStepsWhileWaiting?: boolean;
}

let walkthroughId = 0;

export function openPermissionWalkthrough(doc: Document, kind: PermissionKind, options: WalkthroughOptions) {
  installStyle(doc);
  const dialog = element(doc, 'dialog', 'pg-walkthrough');
  dialog.dataset.permissionWalkthrough = kind;
  const heading = element(doc, 'h2', 'pg-heading', kind === 'screen' ? '选好屏幕，让老师看见你的练习'
    : kind === 'camera' ? '打开课堂摄像头' : '打开课堂麦克风');
  heading.id = 'permission-walkthrough-' + ++walkthroughId;
  dialog.setAttribute('aria-labelledby', heading.id);
  const content = element(doc, 'div', 'pg-content');
  const intro = element(doc, 'p', 'pg-intro', '先看手指指哪里，等弹窗打开后再跟着点。');
  content.append(heading, intro, renderPermissionSteps(doc, kind));
  if (kind === 'screen') content.append(element(doc, 'p', 'pg-note', '老师查看时能看到整块屏幕上的内容。你可以随时停止共享。'));
  if (options.previewLessonDevices) content.append(previewDevices(doc));
  const footer = element(doc, 'div', 'pg-footer');
  const skip = element(doc, 'button', 'pg-skip', '暂时跳过');
  const confirm = element(doc, 'button', 'pg-confirm', kind === 'screen' ? '打开屏幕选择器' : '打开设备授权');
  skip.type = 'button'; confirm.type = 'button';
  skip.dataset.permissionSkip = ''; confirm.dataset.permissionContinue = '';
  footer.append(skip, confirm);
  dialog.append(content, footer);
  const previousFocus = doc.activeElement as HTMLElement | null;
  let closed = false;
  let companion: HTMLElement | undefined;
  function close() {
    companion?.remove();
    if (closed) return;
    closed = true;
    if (dialog.open && typeof dialog.close === 'function') dialog.close();
    dialog.remove();
    if (previousFocus?.isConnected && doc.activeElement === doc.body) previousFocus.focus?.({ preventScroll: true });
  }
  function finish(callback: () => void) {
    if (closed) return;
    close();
    // Screen capture needs the transient activation from this very click.
    callback();
  }
  skip.addEventListener('click', () => finish(options.onSkip));
  confirm.addEventListener('click', () => finish(() => {
    if (options.keepStepsWhileWaiting) {
      companion = element(doc, 'aside', 'pg-waiting');
      companion.dataset.permissionWaiting = kind;
      companion.append(element(doc, 'strong', '', '在系统弹窗里跟着手指点'), renderPermissionSteps(doc, kind));
      doc.body.append(companion);
    }
    options.onConfirm();
  }));
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(options.onSkip); });
  doc.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else { dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.open = true; }
  // Focusing a heading keeps the first instruction visible in short windows.
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  return { close };
}
