import type { LessonScreenSnapshot } from './screen';

const style = `
.lesson-screen-consent{box-sizing:border-box;position:fixed;inset:0;z-index:2147483647;width:min(360px,calc(100% - 16px));max-height:calc(100% - 12px);margin:auto;padding:16px;border:1px solid #d7e1ef;border-radius:12px;background:#fff;color:#203149;box-shadow:0 10px 40px #0b203847;font:14px/1.5 system-ui,sans-serif;text-align:left}
.lesson-screen-consent[hidden],.lesson-screen-consent [hidden]{display:none!important}
.lesson-screen-consent::backdrop{background:#101b2c66}
.lesson-screen-consent strong{display:block;color:#14253d;font-size:16px}
.lesson-screen-consent p{margin:6px 0 12px;color:#52657a}
.lesson-screen-consent footer{display:flex;flex-wrap:wrap;gap:6px;background:transparent}
.lesson-screen-consent button{padding:7px 10px;margin:0;border:1px solid #cad5e2;border-radius:7px;background:#fff;color:#334854;font:600 13px/1.4 system-ui,sans-serif;cursor:pointer}
.lesson-screen-consent [data-lesson-screen-share],.lesson-screen-consent [data-lesson-screen-open-page]{background:#146763;border-color:#146763;color:#fff}
.lesson-screen-consent button:focus-visible{outline:2px solid #247ca0;outline-offset:2px}
`;

export function createScreenConsent(doc: Document, approve: (source: Window) => void, decline: () => void, returnToPage?: () => void) {
  const dialog = doc.createElement('dialog');
  dialog.className = 'lesson-screen-consent'; dialog.dataset.lessonScreenConsent = '';
  dialog.dataset.liveSharePrivate = ''; dialog.dataset.lessonUi = ''; dialog.hidden = true;
  dialog.setAttribute('aria-label', '老师请求查看你的整个屏幕');
  const css = doc.createElement('style'); css.textContent = style;
  const heading = doc.createElement('strong'); heading.textContent = '老师请求查看你的整个屏幕';
  const message = doc.createElement('p'); message.textContent = '共享后，老师能看到你选中的屏幕。离开课堂时会自动停止，也可以在浏览器中停止共享。';
  const actions = doc.createElement('footer');
  const allow = doc.createElement('button'); allow.type = 'button'; allow.dataset.lessonScreenShare = '';
  allow.addEventListener('click', () => { if (doc.defaultView) approve(doc.defaultView); });
  const back = doc.createElement('button'); back.type = 'button'; back.dataset.lessonScreenOpenPage = ''; back.textContent = '回页面授权';
  back.addEventListener('click', () => returnToPage?.());
  const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.dataset.lessonScreenDecline = '';
  cancel.autofocus = true; cancel.textContent = '暂不共享'; cancel.addEventListener('click', decline);
  dialog.addEventListener('cancel', event => { event.preventDefault(); if (!cancel.disabled) decline(); });
  actions.append(allow, back, cancel); dialog.append(css, heading, message, actions); doc.body.append(dialog);

  return {
    update(state: LessonScreenSnapshot) {
      if (!state.requested) {
        if (dialog.open) { if (dialog.close) dialog.close(); else dialog.removeAttribute('open'); }
        dialog.hidden = true; return;
      }
      const usePage = !!returnToPage && state.needsPageAuthorization;
      allow.hidden = usePage; back.hidden = !usePage;
      allow.textContent = state.starting ? '正在等待授权…' : '选择整个屏幕';
      allow.disabled = state.starting; cancel.disabled = state.starting;
      if (dialog.open || !dialog.isConnected || doc.defaultView?.closed) return;
      dialog.hidden = false;
      if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
    },
    focus() { allow.focus(); },
    dispose() { dialog.remove(); },
  };
}
