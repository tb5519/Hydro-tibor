interface HomeworkProblem {
  domainId: string;
  docId: number;
  pid?: string;
  title: string;
}

const keyOf = (problem: HomeworkProblem) => JSON.stringify([problem.domainId, problem.docId]);

export function bindHomeworkProblemPicker(picker: HTMLElement) {
  const source = picker.querySelector<HTMLSelectElement>('[data-homework-source]')!;
  const query = picker.querySelector<HTMLInputElement>('[data-homework-query]')!;
  const matches = picker.querySelector<HTMLElement>('[data-homework-matches]')!;
  const status = picker.querySelector<HTMLElement>('[data-homework-status]')!;
  const results = picker.querySelector<HTMLElement>('[data-homework-results]')!;
  const list = picker.querySelector<HTMLElement>('[data-homework-selected]')!;
  const value = picker.querySelector<HTMLInputElement>('[name="problemSources"]')!;
  const local = picker.closest('form')!.querySelector<HTMLElement>('[data-homework-local-pids]');
  const names = new Map(Array.from(source.options, option => [option.value, option.text]));
  const initial: HomeworkProblem[] = JSON.parse(picker.dataset.initial!);
  const selected = new Map(initial.map(problem => [keyOf(problem), problem]));

  function syncSelection() {
    value.value = JSON.stringify(Array.from(selected.values(), ({ domainId, docId }) => ({ domainId, docId })));
    list.replaceChildren();
    for (const [key, problem] of selected) {
      const item = document.createElement('li');
      const text = document.createElement('span');
      const detail = document.createElement('small');
      detail.textContent = [names.get(problem.domainId) || problem.domainId, problem.pid || problem.docId].join(' · ');
      text.append(problem.title, detail);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'homework-picker__remove';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `移除 ${problem.title}（${detail.textContent}）`);
      remove.onclick = () => {
        const index = Array.from(list.children).indexOf(item);
        selected.delete(key);
        syncSelection();
        (list.children[Math.min(index, list.children.length - 1)]?.querySelector('button') || query).focus();
      };
      item.append(text, remove);
      list.append(item);
    }
    results.querySelectorAll<HTMLButtonElement>('[data-problem-key]').forEach((button) => {
      const chosen = selected.has(button.dataset.problemKey!);
      button.setAttribute('aria-pressed', String(chosen));
      button.lastElementChild!.textContent = chosen ? '已选' : '＋';
    });
    value.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function showStatus(message: string) {
    status.textContent = message;
    status.hidden = !message;
  }

  let timer: ReturnType<typeof setTimeout>;
  let pending: AbortController | undefined;
  function search(delay = 0) {
    clearTimeout(timer);
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    matches.hidden = false;
    results.replaceChildren();
    showStatus('正在查找题目…');
    timer = setTimeout(async () => {
      const url = new URL(picker.dataset.searchUrl!, window.location.href);
      url.searchParams.set('sourceDomain', source.value);
      url.searchParams.set('q', query.value.trim());
      try {
        const response = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error('search failed');
        const { pdocs }: { pdocs: HomeworkProblem[] } = await response.json();
        if (controller.signal.aborted) return;
        showStatus(pdocs.length ? '' : '没有找到题目');
        for (const problem of pdocs) {
          const key = keyOf(problem);
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'homework-picker__result';
          button.dataset.problemKey = key;
          const id = document.createElement('small');
          id.textContent = String(problem.pid || problem.docId);
          const title = document.createElement('span');
          title.textContent = problem.title;
          const state = document.createElement('small');
          state.setAttribute('aria-hidden', 'true');
          state.textContent = selected.has(key) ? '已选' : '＋';
          button.setAttribute('aria-pressed', String(selected.has(key)));
          button.append(id, title, state);
          button.onclick = () => {
            if (selected.has(key)) selected.delete(key);
            else selected.set(key, problem);
            syncSelection();
          };
          results.append(button);
        }
      } catch {
        if (!controller.signal.aborted) showStatus('题库暂时无法加载，请重新搜索');
      }
    }, delay);
  }

  query.addEventListener('focus', () => search());
  query.addEventListener('input', () => search(180));
  query.addEventListener('keydown', (event) => {
    if (event.isComposing || event.key !== 'Enter') return;
    event.preventDefault();
    const first = results.querySelector('button');
    if (first && !matches.hidden) first.focus();
    else search();
  });
  source.addEventListener('change', () => search());
  picker.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !matches.hidden) {
      query.focus();
      matches.hidden = true;
    }
  });
  picker.addEventListener('focusout', (event) => {
    if (!picker.contains(event.relatedTarget as Node | null)) matches.hidden = true;
  });

  syncSelection();
  if (local) {
    local.querySelector<HTMLInputElement>('[name="pids"]')!.disabled = true;
    local.hidden = true;
  }
  picker.hidden = false;
  value.disabled = false;
}
