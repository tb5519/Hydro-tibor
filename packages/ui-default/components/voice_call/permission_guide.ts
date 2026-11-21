import { renderPermissionSteps } from './permission_walkthrough';

export interface VoicePermissionGuideOptions {
  container?: HTMLElement;
  device?: 'microphone' | 'camera';
  heading?: string;
  onVisibility?(): void;
  cancelLabel?(): string;
  onCancel?(): void;
  onRetry(): void;
}

let guideId = 0;

// Keep device instructions in the document that owns the browser prompts, even
// when the teacher moves the video panel to a desktop picture-in-picture window.
export function mountLessonDeviceGuides(container: HTMLElement, retryAudio: () => void, retryCamera: () => void) {
  const doc = container.ownerDocument;
  const region = doc.createElement('section');
  region.className = 'lesson-device-guides'; region.dataset.lessonDeviceGuides = '';
  region.dataset.liveSharePrivate = ''; region.dataset.lessonUi = ''; region.hidden = true;
  region.setAttribute('aria-label', '课堂设备授权'); doc.body.append(region);
  const back = doc.createElement('button');
  back.type = 'button'; back.className = 'lesson-device-guides-back'; back.hidden = true;
  back.textContent = '回课堂页查看设备授权步骤'; container.append(back);
  const returnToPage = () => { doc.defaultView?.focus(); region.querySelector<HTMLButtonElement>('.lesson-device-guide:not([hidden]) button:not([hidden])')?.focus(); };
  back.addEventListener('click', returnToPage);
  const refresh = () => {
    region.hidden = !region.querySelector('.lesson-device-guide:not([hidden])');
    back.hidden = region.hidden || container.ownerDocument === doc;
  };
  const microphone = mountVoicePermissionGuide(doc, { container: region, device: 'microphone', onRetry: retryAudio, onVisibility: refresh });
  const camera = mountVoicePermissionGuide(doc, { container: region, device: 'camera', onRetry: retryCamera, onVisibility: refresh });
  return { microphone, camera, refresh, dispose() {
    microphone.dispose(); camera.dispose(); back.removeEventListener('click', returnToPage); back.remove(); region.remove();
  } };
}

// The student can read these steps before Accept, and the teacher before Dial.
// Neither opening the picker nor receiving a ring can request a microphone.
export function mountVoicePermissionPreview(doc: Document) {
  const root = doc.createElement('div'); root.className = 'voice-permission-preview'; root.dataset.voicePermissionPreview = '';
  const text = doc.createElement('p');
  const steps = renderPermissionSteps(doc, 'microphone'); root.append(text, steps);
  let generation = 0;
  let status: PermissionStatus | undefined;
  let handler: (() => void) | undefined;
  function hide() {
    generation++; if (handler) status?.removeEventListener?.('change', handler);
    handler = undefined; status = undefined; root.remove();
  }
  return {
    show(parent: HTMLElement, before: HTMLElement) {
      if (root.parentElement === parent) return;
      hide(); const attempt = generation; root.hidden = true; parent.insertBefore(root, before);
      const display = (state?: PermissionState) => {
        if (attempt !== generation) return;
        root.hidden = state === 'granted'; steps.hidden = state === 'denied';
        text.textContent = state === 'denied' ? '麦克风权限已关闭。可以先在地址栏的网站设置中允许麦克风。'
          : '如果浏览器询问能否使用麦克风，请在弹出的提示里点“允许”。';
      };
      try {
        const query = doc.defaultView?.navigator.permissions?.query({ name: 'microphone' as PermissionName });
        if (!query) { display(); return; }
        void query.then(result => {
          if (attempt !== generation) return;
          status = result; handler = () => display(result.state);
          result.addEventListener?.('change', handler); handler();
        }, () => display());
      } catch { display(); }
    }, hide,
  };
}

export function permissionDenied(error: any) {
  return error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError';
}

export function macBrowser(nav: Navigator) {
  if (!/Mac/.test(nav.platform || nav.userAgent) || nav.maxTouchPoints > 1) return '';
  const ua = nav.userAgent;
  if (/Edg\//.test(ua)) return 'Microsoft Edge';
  if (/Chrome\/|Chromium\//.test(ua)) return 'Chrome';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return '当前浏览器';
}

export function macSystemPermission(browser: string, device: '麦克风' | '摄像头' | '屏幕录制') {
  const pane = device === '屏幕录制' ? '录屏与系统录音（或「屏幕录制」）' : device;
  return `苹果菜单 → 系统设置 → 隐私与安全性（或「隐私与安全」）→ ${pane}，为 ${browser} 打开开关。`;
}

// Browser permission prompts belong to browser chrome, not the page. This
// guide points towards that area without pretending to locate its Allow button.
export function mountVoicePermissionGuide(ownerDocument: Document, options: VoicePermissionGuideOptions) {
  const view = ownerDocument.defaultView!;
  const inline = !!options.container;
  const device = options.device || 'microphone';
  const label = device === 'camera' ? '摄像头' : '麦克风';
  const browser = macBrowser(view.navigator);
  const className = inline ? 'lesson-device-guide' : 'voice-permission-guide';
  const prefix = `${className}-${++guideId}`;
  const node = <T extends keyof HTMLElementTagNameMap>(tag: T, cssClass: string, text = '') => {
    const element = ownerDocument.createElement(tag);
    element.className = cssClass; element.textContent = text; return element;
  };
  const root = node('div', className);
  root.hidden = true; root.dataset.state = 'idle';
  if (inline) root.dataset.lessonDevicePermission = device; else root.dataset.voicePermissionGuide = '';
  root.setAttribute('data-live-share-private', ''); root.setAttribute('role', inline ? 'group' : 'dialog');
  if (inline) root.setAttribute('aria-live', 'polite'); else root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-labelledby', `${prefix}-title`);
  root.setAttribute('aria-describedby', `${prefix}-copy`);
  const browserArrow = ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'svg');
  browserArrow.classList.add(`${className}__browser-arrow`);
  browserArrow.setAttribute('viewBox', '0 0 140 144'); browserArrow.setAttribute('aria-hidden', 'true');
  const arrowPath = ownerDocument.createElementNS(browserArrow.namespaceURI, 'path');
  arrowPath.setAttribute('d', 'M112 126C50 123 46 81 46 16M20 43L46 16L73 43'); browserArrow.append(arrowPath);
  const card = node('div', `${className}__card`);
  const title = node('h2', `${className}__title`); title.id = `${prefix}-title`;
  const copy = node('p', `${className}__copy`); copy.id = `${prefix}-copy`;
  const hint = node('p', `${className}__hint`);
  const macHelp = node('details', `${className}__hint`);
  macHelp.hidden = true;
  if (browser) macHelp.append(node('summary', '', '在 Mac 系统设置里检查权限'), node('p', '', macSystemPermission(browser, label)));
  const playbackArrow = node('span', `${className}__playback-arrow`, '↓');
  playbackArrow.setAttribute('aria-hidden', 'true'); playbackArrow.hidden = true;
  const steps = renderPermissionSteps(ownerDocument, device);
  const retry = node('button', `${className}__retry`); retry.type = 'button'; retry.hidden = true;
  retry.dataset.voicePermissionRetry = '';
  const cancel = node('button', `${className}__cancel`, inline ? '收起提示' : '取消接听'); cancel.type = 'button';
  cancel.dataset.voicePermissionCancel = '';
  if (!inline) card.append(node('p', `${className}__eyebrow`, options.heading || '语音通话'));
  card.append(title, copy, steps, hint, playbackArrow, retry, cancel); root.append(browserArrow, card);
  if (browser) hint.after(macHelp);
  (options.container || ownerDocument.body).append(root);

  let disposed = false;
  let dismissed = false;
  let generation = 0;
  let pending = false;
  let timer = 0;
  let permission: PermissionStatus | null = null;
  let permissionChange: (() => void) | null = null;
  let permissionState: PermissionState | 'unknown' = 'unknown';
  let previousFocus: HTMLElement | null = null;
  let continuePreview: ((proceed: boolean) => void) | null = null;

  function rememberFocus() {
    const active = ownerDocument.activeElement as HTMLElement | null;
    if (!previousFocus && active && !root.contains(active) && typeof active.focus === 'function') previousFocus = active;
  }
  function clearPending() {
    generation++; pending = false; view.clearTimeout(timer); timer = 0;
    if (permission && permissionChange) permission.removeEventListener?.('change', permissionChange);
    permission = null; permissionChange = null;
  }
  function hide() {
    const finish = continuePreview; continuePreview = null; finish?.(false);
    clearPending(); root.hidden = true; root.dataset.state = 'idle'; options.onVisibility?.();
    macHelp.open = false;
    // Do not steal focus from browser chrome while its permission prompt is up.
    if (root.contains(ownerDocument.activeElement) && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    previousFocus = null;
  }
  function show(state: 'preview' | 'pending' | 'blocked' | 'playback') {
    if (disposed) return;
    rememberFocus(); root.dataset.state = state; root.hidden = false;
    macHelp.hidden = state !== 'blocked'; steps.hidden = state !== 'pending' && state !== 'preview';
    cancel.textContent = state === 'preview' ? '暂不开启' : options.cancelLabel?.() || (inline ? '收起提示' : '取消接听');
    browserArrow.toggleAttribute('hidden', state === 'playback'); playbackArrow.hidden = state !== 'playback';
    retry.hidden = state === 'pending';
    retry.disabled = state === 'blocked' && pending;
    if (state === 'preview') {
      title.textContent = `准备开启${label}`;
      copy.textContent = `先看图。点击下方按钮后，在浏览器的${label}提示里选择“允许”。`;
      hint.textContent = '也可以先听老师说话，稍后再开。';
      retry.textContent = `打开${label}授权`;
    } else if (state === 'pending') {
      title.textContent = `点一下“允许”，开启${label}`;
      copy.textContent = permissionState === 'prompt'
        ? `在浏览器上方的${label}提示里，点击“允许”或“本次允许”。`
        : `如果浏览器弹出${label}提示，请点击“允许”或“本次允许”。`;
      hint.textContent = device === 'camera' ? '想只用语音上课，也可以在浏览器里选“暂不允许”。'
        : '在网页上方的地址栏旁找找看。手机上也可能在屏幕下方。';
    } else if (state === 'blocked') {
      title.textContent = `${label}还没有打开`;
      copy.textContent = `点击地址栏旁的权限图标，找到“${label}”，选“允许”，再回到这里重试。`;
      hint.textContent = device === 'camera' ? '不开摄像头也可以继续上课。若已经允许，请家长帮你检查设备的相机设置。'
        : '如果网站已经显示“允许”，请家长帮你在设备设置里打开浏览器的麦克风。';
      if (browser) {
        if (browser === 'Safari') {
          const item = device === 'camera' ? '相机（摄像头）' : label;
          copy.textContent = `在「Safari 浏览器 → 设置 → 网站 → ${item}」中，找到课堂网站，选「允许」，再回来重试。`;
        } else if (browser === 'Chrome' || browser === 'Microsoft Edge') {
          copy.textContent = `点 ${browser} 地址栏左侧的网站信息图标，找到「${label}」，为课堂网站选「允许」，再回来重试。`;
        }
        hint.textContent = device === 'camera' ? '不开摄像头也可以继续上课。' : '如果网站已经允许，可以检查下面的 Mac 系统权限。';
      }
      retry.textContent = inline ? `重试${label}` : '我已允许，重新连接';
    } else {
      title.textContent = '点一下，听到对方的声音';
      copy.textContent = '浏览器暂停了声音，点击下面的按钮继续通话。';
      hint.textContent = '这一步在页面里完成。';
      retry.textContent = '点击开启声音';
    }
    if (state !== 'playback' && root.ownerDocument !== ownerDocument) copy.prepend('先回到上课网页。');
    // Focus only after a resolved permission error or a playback failure, never
    // while a native prompt may be waiting for the child's choice.
    options.onVisibility?.();
    if (!inline && !retry.hidden && !retry.disabled) retry.focus({ preventScroll: true });
  }
  function blocked() { if (!disposed && !dismissed) { clearPending(); show('blocked'); } }
  function playbackBlocked() { if (!disposed) { clearPending(); show('playback'); } }
  function begin() {
    if (disposed) return;
    hide(); rememberFocus(); pending = true; dismissed = false; permissionState = 'unknown';
    const attempt = generation;
    timer = view.setTimeout(() => {
      timer = 0;
      if (!disposed && pending && attempt === generation && permissionState !== 'granted' && permissionState !== 'denied') show('pending');
    }, 500);
    const permissions = view.navigator.permissions;
    if (!permissions?.query) return;
    try {
      // This observation is deliberately not awaited: getUserMedia/resume must
      // still start synchronously in the original Accept click.
      void permissions.query({ name: device as PermissionName }).then((result) => {
        if (disposed || !pending || attempt !== generation) return;
        permission = result;
        permissionChange = () => {
          if (disposed || !pending || attempt !== generation) return;
          permissionState = result.state;
          if (result.state === 'granted') hide();
          else if (result.state === 'denied') {
            // The native request owns its result. Do not allow a second retry
            // while the first device call is still opening or being refused.
            view.clearTimeout(timer); timer = 0; show('blocked');
          }
          else show('pending');
        };
        result.addEventListener?.('change', permissionChange);
        permissionChange();
      }).catch(() => { /* Unsupported permission names use the generic guide. */ });
    } catch { /* Some browsers throw synchronously for microphone queries. */ }
  }
  // Used on classroom entry when no screen walkthrough preceded the devices.
  // Each device proceeds independently so a camera decision never holds up audio.
  function beforeRequest(): Promise<boolean> {
    hide(); dismissed = false; const attempt = generation;
    const permissions = view.navigator.permissions;
    if (!permissions?.query) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
      continuePreview = resolve;
      const proceed = () => {
        if (attempt !== generation || disposed) return;
        continuePreview = null; hide(); resolve(true);
      };
      // A stalled permission query must never block listening or device setup.
      timer = view.setTimeout(proceed, 500);
      try {
        void permissions.query({ name: device as PermissionName }).then(result => {
          if (attempt !== generation || disposed) return;
          view.clearTimeout(timer); timer = 0;
          if (result.state !== 'prompt') { proceed(); return; }
          permission = result;
          permissionChange = () => { if (result.state !== 'prompt') proceed(); };
          result.addEventListener?.('change', permissionChange);
          show('preview');
        }, proceed);
      } catch { proceed(); }
    });
  }
  const onCancel = () => { dismissed = true; hide(); options.onCancel?.(); };
  const onRetry = () => {
    const finish = continuePreview; continuePreview = null; hide();
    if (finish) finish(true); else options.onRetry();
  };
  cancel.addEventListener('click', onCancel); retry.addEventListener('click', onRetry);
  const onKeyDown = (event: KeyboardEvent) => {
    if (root.hidden || disposed) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel(); }
    else if (event.key === 'Tab') {
      const buttons: HTMLElement[] = [retry, cancel].filter((button) => !button.hidden && !button.disabled);
      if (browser && !macHelp.hidden) buttons.unshift(macHelp.querySelector('summary')!);
      const current = buttons.indexOf(ownerDocument.activeElement as HTMLButtonElement);
      const next = current < 0 ? (event.shiftKey ? buttons.length - 1 : 0)
        : (current + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length;
      event.preventDefault(); buttons[next].focus({ preventScroll: true });
    }
  };
  if (!inline) ownerDocument.addEventListener('keydown', onKeyDown, true);
  return {
    begin, beforeRequest, granted: hide, blocked, playbackBlocked, hide,
    dispose() {
      if (disposed) return;
      hide(); disposed = true; ownerDocument.removeEventListener('keydown', onKeyDown, true);
      cancel.removeEventListener('click', onCancel); retry.removeEventListener('click', onRetry); root.remove();
    },
  };
}
