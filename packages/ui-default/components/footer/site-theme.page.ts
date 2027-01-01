import { AutoloadPage } from 'vj/misc/Page';
import { request } from 'vj/utils';

function initSiteTheme(picker: HTMLElement) {
  const trigger = picker.querySelector<HTMLButtonElement>('.site-theme__trigger');
  const panel = picker.querySelector<HTMLElement>('.site-theme__panel');
  const status = picker.querySelector<HTMLElement>('.site-theme__status');
  const choices = Array.from(picker.querySelectorAll<HTMLButtonElement>('[data-palette]'));
  if (!trigger || !panel || !status || !choices.length || picker.dataset.ready) return;
  picker.dataset.ready = 'true';
  const root = document.documentElement;
  const endpoint = picker.dataset.preferenceUrl;
  let saved = choices.find((button) => button.dataset.palette === root.dataset.siteTheme) || choices[0];
  let selected = saved;
  let saving = false;

  function apply(button: HTMLButtonElement) {
    selected = button;
    root.dataset.siteTheme = button.dataset.palette;
    for (const option of choices) option.setAttribute('aria-pressed', String(option === button));
    trigger.title = `页面主题 · ${button.textContent.trim()}`;
  }

  // Coalesce rapid clicks while a write is in flight. Never persist an earlier
  // choice over a later one, including a return to the original palette.
  async function persist() {
    if (saving) return;
    saving = true;
    status.textContent = '';
    while (selected !== saved) {
      const choice = selected;
      const siteTheme = choice.dataset.palette;
      try {
        if (endpoint) await request.post(endpoint, { siteTheme }, { timeout: 10000 });
        else localStorage.setItem('onebyone.guest.siteTheme', siteTheme);
        saved = choice;
      } catch {
        if (choice === selected) {
          apply(saved);
          status.textContent = '主题未保存，请重试';
        }
      }
    }
    saving = false;
  }

  function close(restoreFocus = false) {
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function open() {
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    selected.focus({ preventScroll: true });
    selected.scrollIntoView({ block: 'nearest' });
  }

  apply(saved);
  trigger.addEventListener('click', () => (panel.hidden ? open() : close()));
  choices.forEach((button) => {
    button.addEventListener('click', () => {
      apply(button);
      close(true);
      void persist();
    });
  });
  picker.addEventListener('keydown', (event) => {
    if (panel.hidden) {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      open();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    const index = choices.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    // The bottom tile spans all three columns. Enter it from any column,
    // then return to the middle column when moving vertically.
    const last = choices.length - 1;
    const target = {
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      ArrowUp: index === last ? last - 2 : (index < 3 ? last : index - 3),
      ArrowDown: index === last ? 1 : Math.min(last, index + 3),
    };
    if (!Object.hasOwn(target, event.key)) return;
    event.preventDefault();
    choices[target[event.key]].focus();
  });
  function dismiss(event: Event) {
    if (!panel.hidden && !picker.contains(event.target as Node)) close();
  }
  document.addEventListener('pointerdown', dismiss, true);
  document.addEventListener('focusin', dismiss, true);
}

export default new AutoloadPage('siteThemePage', () => {
  document.querySelectorAll<HTMLElement>('[data-site-picker]').forEach(initSiteTheme);
});
