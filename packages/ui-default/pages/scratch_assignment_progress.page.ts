import { NamedPage } from 'vj/misc/Page';

export default new NamedPage('scratch_assignment', () => {
  const panel = document.querySelector<HTMLElement>('[data-assignment-progress]');
  if (!panel) return;
  const rows = [...panel.querySelectorAll<HTMLElement>('[data-progress-row]')];
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>('[data-progress-filter]')];
  const search = panel.querySelector<HTMLInputElement>('[data-progress-search]');
  const empty = panel.querySelector<HTMLElement>('[data-progress-empty]');
  const table = panel.querySelector<HTMLElement>('[data-progress-table]');
  const count = panel.querySelector<HTMLElement>('[data-progress-count]');
  const reset = panel.querySelector<HTMLButtonElement>('[data-progress-reset]');
  const review = panel.querySelector<HTMLAnchorElement>('[data-progress-review]');
  const view = panel.ownerDocument.defaultView;
  const initial = new view.URL(view.location.href).searchParams;
  const requested = initial.get('progress') === 'changes_requested' ? 'changes' : initial.get('progress');
  let filter = buttons.some((button) => button.dataset.progressFilter === requested) ? requested : 'all';
  const student = initial.get('student');
  if (search && /^\d+$/.test(student || '')) search.value = `UID ${student}`;

  const update = (save = false) => {
    const query = (search?.value || '').trim().toLocaleLowerCase();
    const uid = /^uid\s*(\d+)$/.exec(query)?.[1];
    let visible = 0;
    let firstPending: HTMLAnchorElement | undefined;
    for (const row of rows) {
      const historical = row.dataset.historical === 'true';
      const matches = filter === 'history' ? historical : !historical && (filter === 'all'
        || (filter === 'pending' && row.dataset.pending === 'true')
        || (filter === 'missing' && row.dataset.missing === 'true')
        || (filter === 'new' && row.dataset.new === 'true')
        || (filter === 'changes' && row.dataset.changesRequested === 'true')
        || (filter === 'completed' && row.dataset.completed === 'true')
        || (filter === 'incomplete' && row.dataset.completed !== 'true'));
      row.hidden = !matches || (uid ? row.dataset.uid !== uid : !(row.dataset.name || '').toLocaleLowerCase().includes(query));
      if (row.hidden) continue;
      visible++;
      if (!firstPending && review && !historical && row.dataset.pending === 'true') {
        firstPending = row.querySelector<HTMLAnchorElement>('.scd-review') || undefined;
      }
    }
    buttons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.progressFilter === filter)));
    if (empty) empty.hidden = visible > 0 || rows.length === 0;
    if (table) table.hidden = !visible;
    if (count) count.textContent = `${visible} 位学员`;
    if (reset) reset.hidden = !query && filter === 'all';
    if (review) {
      review.hidden = !firstPending;
      if (firstPending) review.href = firstPending.href;
    }
    if (save) {
      // Preserve the list's filters when returning from a review. Never put a
      // free-text learner search into the URL.
      const url = new view.URL(view.location.href);
      if (filter === 'all') url.searchParams.delete('progress');
      else url.searchParams.set('progress', filter === 'changes' ? 'changes_requested' : filter);
      if (!uid || uid !== student) url.searchParams.delete('student');
      if (url.href !== view.location.href) view.history.replaceState(view.history.state, '', url.href);
    }
  };
  const select = (value: string, clearSearch = false) => {
    filter = value || 'all';
    if (clearSearch && search) search.value = '';
    update(true);
  };
  buttons.forEach((button) => button.addEventListener('click', () => select(button.dataset.progressFilter)));
  panel.querySelectorAll<HTMLElement>('[data-progress-quick]').forEach((link) => link.addEventListener('click', () => {
    select(link.dataset.progressQuick, true);
  }));
  reset?.addEventListener('click', () => { select('all', true); search?.focus(); });
  search?.addEventListener('input', () => update(true));
  update();
});
