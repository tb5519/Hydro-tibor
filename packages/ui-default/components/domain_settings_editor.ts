import { prepareDomainAvatar } from '../utils/domain_avatar';
import { captureBackgroundPoster } from './background_video';

interface PosterSettings { image?: string; video?: string; videoPoster?: string }
interface SaveResult { success?: boolean; avatarUrl?: string; config?: PosterSettings }

export function bindDomainSettingsEditor(root: HTMLElement) {
  if (!root || root.dataset.domainBound) return;
  root.dataset.domainBound = 'true';
  const win = root.ownerDocument.defaultView!;
  const get = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const form = get<HTMLFormElement>('[data-domain-form]');
  const links = [...root.querySelectorAll<HTMLAnchorElement>('[data-domain-link]')];
  const selectedLink = get<HTMLAnchorElement>('[data-domain-link][aria-current=true]');
  const search = get<HTMLInputElement>('[data-domain-search]');
  const save = get<HTMLButtonElement>('[data-settings-save]');
  const status = get('[data-settings-status]');
  const modal = get<HTMLDialogElement>('[data-unsaved-dialog]');
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-domain-tab]')];
  const panels = [...form.querySelectorAll<HTMLElement>('[data-domain-panel]')];
  const files = [...form.querySelectorAll<HTMLInputElement>('[data-media-input]')];
  const clearButtons = [...form.querySelectorAll<HTMLButtonElement>('[data-clear-media]')];
  const name = get<HTMLInputElement>('[name=name]');
  const title = get<HTMLInputElement>('[name=title]');
  const subtitle = get<HTMLInputElement>('[name=subtitle]');
  const join = get<HTMLInputElement>('[name=enabled]');
  const preview = get<HTMLElement>('[data-poster-preview]');
  const switchSave = get<HTMLButtonElement>('[data-save-switch]');
  let nextDomain = '';
  let busy = false;
  let departing = false;
  const values = () => new URLSearchParams([...new FormData(form)] as string[][]).toString();
  let saved = values();

  function message(text: string, state = '') {
    status.textContent = text;
    status.dataset.state = state;
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    if (departing || (!busy && values() === saved)) return;
    event.preventDefault();
    event.returnValue = '';
  }
  function syncButtons() {
    const dirty = values() !== saved;
    save.disabled = busy || !dirty;
    switchSave.disabled = busy;
    for (const control of [...files, ...clearButtons]) control.disabled = busy;
    if (dirty || busy) win.addEventListener('beforeunload', beforeUnload);
    else win.removeEventListener('beforeunload', beforeUnload);
  }
  function showTab(id: string, focus = false) {
    for (const tab of tabs) {
      const selected = tab.dataset.domainTab === id;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute('aria-selected', String(selected));
      if (selected && focus) tab.focus();
    }
    for (const panel of panels) panel.hidden = panel.dataset.domainPanel !== id;
  }
  function refreshPreview() {
    get('[data-domain-profile-name]').textContent = name.value.trim() || '域名称';
    get('[data-join-code]').hidden = !join.checked;
    get('[data-join-note]').textContent = join.checked ? '学员可在「加入新域」中找到并加入。' : '由老师在「学员管理」中添加学员。';
    if (preview) {
      get('[data-preview-title]').textContent = title.value.trim() || title.placeholder;
      get('[data-preview-subtitle]').textContent = subtitle.value.trim() || subtitle.placeholder;
      const layout = get<HTMLInputElement>('[name=layout]:checked').value;
      preview.dataset.layout = layout;
      get('[data-poster-spec]').textContent = layout === 'popout'
        ? '推荐 3600 × 1080 的透明 PNG 或 WebP，最大 8 MB。' : '推荐 2160 × 600，JPG、PNG 或 WebP，最大 8 MB。';
    }
  }
  function refreshPosterMedia(config: PosterSettings) {
    const image = get<HTMLImageElement>('[data-poster-image]');
    const src = config.image || config.videoPoster;
    if (src) image.src = src;
    else image.removeAttribute('src');
    image.hidden = !src;
    get('[data-clear-media=image]').hidden = !config.image;
    get('[data-clear-media=video]').hidden = !config.video;
    get('[data-video-description]').textContent = config.video ? '已设置视频，普通横幅模式下循环播放。' : '可选，支持 MP4、WebM，最大 40 MB。';
  }
  async function post(url: string, data: FormData): Promise<SaveResult> {
    const response = await win.fetch(url, { method: 'POST', body: data, credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' } });
    const body = await response.json().catch(() => null);
    if (!response.ok || (!body?.success && !body?.avatarUrl)) {
      if (response.status === 401 || response.status === 403) throw new Error('当前账号没有保存权限，请确认登录身份。');
      throw new Error(typeof body?.error?.message === 'string' ? body.error.message : '未能保存，请稍后重试。');
    }
    return body;
  }
  function go(url: string) {
    departing = true;
    win.location.assign(url);
  }
  function onEdit() {
    if (busy) return;
    refreshPreview();
    syncButtons();
    message(values() === saved ? '' : '有未保存的更改');
  }
  async function submit(toDomain = '') {
    if (busy || !form.reportValidity()) return;
    const payload = new FormData(form);
    const submitted = values();
    busy = true; syncButtons(); message('正在保存…');
    try {
      await post(form.action, payload);
      saved = submitted;
      const submittedName = String(payload.get('name')).trim();
      selectedLink.querySelector('[data-domain-link-name]')!.textContent = submittedName;
      get('[data-dirty-domain]').textContent = submittedName;
      get('[data-save-target-name]').textContent = submittedName;
      if (toDomain && values() === saved) { go(toDomain); return; }
      message(values() === saved ? '已保存更改' : '还有新的更改待保存', 'success');
    } catch (error) {
      message(error.message || '保存失败，请重试。', 'error');
    } finally { busy = false; refreshPreview(); syncButtons(); }
  }

  async function updateMedia(kind: string, input?: HTMLInputElement) {
    const file = input?.files?.[0];
    if (busy || (input && !file)) return;
    busy = true; syncButtons();
    message(input ? '正在处理并保存素材…' : '正在移除素材…');
    try {
      const data = new FormData();
      if (kind === 'avatar' && file) {
        data.set('operation', 'upload_avatar');
        data.set('file', await prepareDomainAvatar(file), 'avatar.png');
        const result = await post(root.dataset.avatarUrl!, data);
        if (!result.avatarUrl) throw new Error('未收到图片地址，请刷新后确认。');
        get<HTMLImageElement>('[data-domain-avatar]').src = result.avatarUrl;
        selectedLink.querySelector('img')!.src = result.avatarUrl;
      } else {
        if (file && kind === 'image' && (!file.size || file.size > 8 * 1024 * 1024 || !/\.(png|jpe?g|webp)$/i.test(file.name))) {
          throw new Error('请选择不超过 8 MB 的 JPG、PNG 或 WebP 图片。');
        }
        data.set('operation', kind === 'video' ? (file ? 'upload_video' : 'clear_video') : (file ? 'upload' : 'clear'));
        if (file) {
          data.set('file', file, file.name);
          if (kind === 'video') data.set('poster', await captureBackgroundPoster(file, win as Window & typeof globalThis), 'video-poster.jpg');
        }
        const result = await post(form.action, data);
        if (!result.config) throw new Error('请刷新页面查看已保存的素材。');
        refreshPosterMedia(result.config);
      }
      message(values() === saved ? '素材已更新' : '素材已更新，其余修改待保存', 'success');
    } catch (error) {
      message(error.message || '素材保存失败，请重试。', 'error');
    } finally {
      if (input) input.value = '';
      busy = false; refreshPreview(); syncButtons();
    }
  }

  get('[data-domain-tabs]').setAttribute('role', 'tablist');
  tabs.forEach((tab, i) => {
    tab.setAttribute('role', 'tab');
    tab.addEventListener('click', () => showTab(tab.dataset.domainTab!));
    tab.addEventListener('keydown', event => {
      const moves = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
      if (!Object.hasOwn(moves, event.key)) return;
      event.preventDefault();
      showTab(tabs[moves[event.key]].dataset.domainTab!, true);
    });
  });
  for (const panel of panels) panel.setAttribute('role', 'tabpanel');
  files.forEach(input => input.addEventListener('change', () => { void updateMedia(input.dataset.mediaInput!, input); }));
  clearButtons.forEach(button => button.addEventListener('click', () => { void updateMedia(button.dataset.clearMedia!); }));
  for (const eventName of ['input', 'change']) form.addEventListener(eventName, event => {
    if (!(event.target as HTMLElement).hasAttribute('data-media-input')) onEdit();
  });
  form.addEventListener('invalid', event => {
    const id = (event.target as HTMLElement).closest<HTMLElement>('[data-domain-panel]')?.dataset.domainPanel;
    if (id) showTab(id);
  }, true);
  form.addEventListener('submit', event => { event.preventDefault(); void submit(); });
  for (const link of links) link.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    if (link === selectedLink || busy) { event.preventDefault(); return; }
    if (saved === values()) return;
    event.preventDefault();
    nextDomain = link.href;
    modal.showModal();
  });
  search?.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    for (const link of links) {
      const domainName = link.querySelector('[data-domain-link-name]')!.textContent!;
      link.hidden = !domainName.toLowerCase().includes(query) && !link.dataset.domainId!.toLowerCase().includes(query);
    }
    get('[data-no-domains]').hidden = links.some(link => !link.hidden);
  });
  get('[data-dismiss-switch]').addEventListener('click', () => modal.close());
  get('[data-discard-switch]').addEventListener('click', () => { modal.close(); go(nextDomain); });
  switchSave.addEventListener('click', () => { modal.close(); void submit(nextDomain); });
  win.addEventListener('pageshow', () => { departing = false; syncButtons(); });
  root.classList.add('is-ready');
  showTab('profile'); refreshPreview(); syncButtons();
}
