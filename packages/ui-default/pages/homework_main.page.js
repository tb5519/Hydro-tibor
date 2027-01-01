import $ from 'jquery';
import { NamedPage } from 'vj/misc/Page';

const normalizeSearch = (value) => String(value || '').normalize('NFKC').trim().toLocaleLowerCase();

function animateLearnerSwitch(workspace, movingDown) {
  if (!workspace.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const frames = [
    { opacity: 0.35, transform: `translateY(${movingDown ? 7 : -7}px)` },
    { opacity: 1, transform: 'translateY(0)' },
  ];
  const timing = { duration: 220, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'backwards' };
  workspace.querySelector('.homework-queue__overview > div')?.animate(frames, timing);

  // Animate every matching question, keeping the controls stationary.
  const items = workspace.querySelectorAll([
    '[data-homework-queue-panel]:not([hidden]) [data-homework-question]:not([hidden]) .homework-queue__question-text',
    '[data-homework-queue-panel]:not([hidden]) .homework-queue__empty:not([hidden])',
    ':scope > .homework-queue__empty:not([hidden])',
  ].join(','));
  items.forEach((item, index) => {
    // Start at 20 ms and taper the gaps so even the last row starts within 130 ms.
    const delay = 20 + (110 * index) / (index + 5);
    item.animate(frames, { ...timing, delay });
  });
}

function initHomeworkQueue(queue) {
  const learnerSearch = queue.querySelector('[data-homework-queue-learner-search]');
  const learners = [...queue.querySelectorAll('[data-homework-queue-learner]')];
  if (learnerSearch) {
    learnerSearch.addEventListener('input', () => {
      const query = normalizeSearch(learnerSearch.value);
      for (const learner of learners) {
        learner.hidden = !normalizeSearch(learner.dataset.homeworkQueueLearner).includes(query);
      }
      queue.querySelector('[data-homework-queue-no-learner]').hidden = learners.some((learner) => !learner.hidden);
    });
  }

  let workspace = queue.querySelector('.homework-queue__workspace');
  if (!workspace.querySelector('[data-homework-queue-view]')) return;
  const viewFor = (url) => {
    const view = url.searchParams.get('view');
    return ['recent', 'done'].includes(view) ? view : 'pending';
  };
  let current = 'pending';
  let searchText = '';
  function refreshQuestions() {
    const query = normalizeSearch(workspace.querySelector('[data-homework-queue-search]')?.value);
    const recent = current === 'recent';
    let matches = false;
    for (const panel of workspace.querySelectorAll('[data-homework-queue-panel]')) {
      panel.hidden = panel.dataset.homeworkQueuePanel !== (recent ? 'done' : current);
      if (panel.hidden) continue;
      for (const row of panel.querySelectorAll('[data-homework-question]')) {
        row.hidden = (recent && !row.hasAttribute('data-homework-recent'))
          || (!!query && !normalizeSearch(row.dataset.homeworkQuestion).includes(query));
        if (!row.hidden) matches = true;
      }
      const empty = panel.querySelector('.homework-queue__empty');
      if (empty) empty.hidden = !!query || recent;
    }
    workspace.querySelector('[data-homework-queue-no-recent]').hidden = !recent || !!query || matches;
    workspace.querySelector('[data-homework-queue-no-question]').hidden = !query || matches;
  }
  function withView(href) {
    const url = new URL(href);
    if (current === 'pending') url.searchParams.delete('view');
    else url.searchParams.set('view', current);
    return url.pathname + url.search + url.hash;
  }
  function selectView(view) {
    if (current !== view) {
      current = view;
      for (const learner of learners) learner.setAttribute('href', withView(learner.href));
    }
    for (const state of workspace.querySelectorAll('[data-homework-queue-view]')) {
      state.setAttribute('aria-pressed', String(state.dataset.homeworkQueueView === current));
    }
    refreshQuestions();
  }
  queue.addEventListener('input', (event) => {
    if (!event.target.matches('[data-homework-queue-search]')) return;
    searchText = event.target.value;
    refreshQuestions();
  });
  queue.addEventListener('click', (event) => {
    const state = event.target.closest('[data-homework-queue-view]');
    if (!state) return;
    selectView(state.dataset.homeworkQueueView);
    if (learners.length) window.history.replaceState(window.history.state, '', withView(window.location.href));
  });
  const initialView = viewFor(new URL(window.location.href));
  if (initialView !== 'pending') selectView(initialView);
  queue.addEventListener('submit', (event) => {
    const title = event.target.dataset.homeworkQuestionRemove;
    if (title === undefined) return;
    // eslint-disable-next-line no-alert -- keep the existing confirmation for the native removal form
    if (workspace.hasAttribute('inert') || !window.confirm(`从该学员的作业清单移除「${title}」？`)) event.preventDefault();
  });

  if (!learners.length || !workspace.dataset.homeworkWorkspaceUid) return;
  const initialUid = workspace.dataset.homeworkWorkspaceUid;
  const roster = new Map(learners.map((link) => [new URL(link.href).searchParams.get('uid'), link]));
  const status = queue.querySelector('[data-homework-queue-status]');
  const message = status.querySelector('span');
  const retry = status.querySelector('button');
  let activeRequest;
  let failedLink;

  const uidFor = (url) => url.searchParams.get('uid') || initialUid;
  async function loadLearner(url, push) {
    const uid = uidFor(url);
    const link = roster.get(uid);
    if (!link || url.origin !== window.location.origin) return;
    const previous = roster.get(workspace.dataset.homeworkWorkspaceUid);
    activeRequest?.abort();
    activeRequest = null;
    queue.querySelector('[data-homework-queue-learner][aria-busy]')?.removeAttribute('aria-busy');
    status.classList.remove('is-error');
    retry.hidden = true;
    message.textContent = '';
    if (previous === link) {
      workspace.removeAttribute('inert');
      if (!push) selectView(viewFor(url));
      else if (uidFor(new URL(window.location.href)) !== uid) {
        window.history.replaceState(null, '', link.href);
      }
      return;
    }

    const controller = new AbortController();
    activeRequest = controller;
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    link.setAttribute('aria-busy', 'true');
    workspace.setAttribute('inert', '');
    const name = link.querySelector('b').textContent;
    message.textContent = `正在加载${name}的作业`;
    try {
      const requestUrl = new URL(url.href);
      requestUrl.searchParams.set('uid', uid);
      requestUrl.searchParams.set('workspace', '1');
      const response = await fetch(requestUrl.href, {
        headers: { Accept: 'text/html' }, credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok || response.redirected) throw new Error('Unavailable homework');
      const html = await response.text();
      if (activeRequest !== controller) return;
      const next = new DOMParser().parseFromString(html, 'text/html').body.firstElementChild;
      if (next?.dataset.homeworkWorkspaceUid !== uid || !next.querySelector('[data-homework-queue-view]')) {
        throw new Error('Unexpected homework workspace');
      }
      // Commit the selected learner and all learner-specific actions together.
      if (push) window.history.pushState({ homeworkQueueUid: uid }, '', url.href);
      previous.removeAttribute('aria-current');
      link.setAttribute('aria-current', 'page');
      workspace.replaceWith(next);
      workspace = next;
      const search = workspace.querySelector('[data-homework-queue-search]');
      if (search) search.value = searchText;
      selectView(viewFor(url));
      message.textContent = `已加载${name}的作业`;
    } catch {
      if (activeRequest !== controller) return;
      if (!push) window.history.replaceState(null, '', previous.href);
      failedLink = link;
      message.textContent = `未能加载${name}的作业，仍在显示${previous.querySelector('b').textContent}的清单。`;
      status.classList.add('is-error');
      retry.hidden = false;
      return;
    } finally {
      window.clearTimeout(timeout);
      if (activeRequest === controller) {
        activeRequest = null;
        link.removeAttribute('aria-busy');
        workspace.removeAttribute('inert');
      }
    }
    animateLearnerSwitch(workspace, learners.indexOf(link) > learners.indexOf(previous));
  }

  queue.addEventListener('click', (event) => {
    const link = event.target.closest('[data-homework-queue-learner]');
    if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!link.hasAttribute('aria-busy')) void loadLearner(new URL(link.href), true);
  });
  retry.addEventListener('click', () => { void loadLearner(new URL(failedLink.href), true); });
  window.addEventListener('popstate', () => { void loadLearner(new URL(window.location.href), false); });
}

const page = new NamedPage('homework_main', () => {
  const queue = document.querySelector('[data-homework-queue]');
  if (queue) {
    initHomeworkQueue(queue);
    return;
  }

  const rosterState = { search: '', filter: 'all' };
  const studentState = { search: '', view: 'pending' };

  const refreshRoster = () => {
    const root = document.querySelector('[data-homework-admin-panel]');
    if (!root) return;
    const cards = [...root.querySelectorAll('[data-homework-roster-card]')];
    const search = root.querySelector('[data-homework-roster-search]');
    if (search) search.value = rosterState.search;
    const query = normalizeSearch(rosterState.search);
    let visible = 0;
    for (const card of cards) {
      const done = card.dataset.homeworkDone === 'true';
      const matchesState = rosterState.filter === 'all' || (rosterState.filter === 'done' ? done : !done);
      card.hidden = !matchesState || !normalizeSearch(card.dataset.homeworkSearch).includes(query);
      if (!card.hidden) visible++;
    }
    root.querySelectorAll('[data-homework-roster-filter]').forEach((button) => {
      const active = button.dataset.homeworkRosterFilter === rosterState.filter;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    root.querySelectorAll('[data-homework-filter-count]').forEach((element) => {
      const done = element.dataset.homeworkFilterCount === 'done';
      element.textContent = String(cards.filter((card) => (card.dataset.homeworkDone === 'true') === done).length);
    });
    const count = root.querySelector('[data-homework-visible-count]');
    if (count) count.textContent = `${visible} 位学员`;
    const empty = root.querySelector('[data-homework-filter-empty]');
    if (empty) empty.hidden = visible > 0;
  };

  const refreshStudent = () => {
    const root = document.querySelector('[data-homework-student-workspace]');
    if (!root) return;
    const query = normalizeSearch(studentState.search);
    let visible = 0;
    root.querySelectorAll('[data-homework-student-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.homeworkStudentPanel !== studentState.view;
      panel.querySelectorAll('[data-homework-student-card]').forEach((card) => {
        card.hidden = !normalizeSearch(card.dataset.homeworkSearch).includes(query);
        if (!panel.hidden && !card.hidden) visible++;
      });
      // A search empty state replaces the normal unassigned/completed message.
      panel.querySelectorAll('.homework-hub__empty').forEach((empty) => { empty.hidden = !!query; });
    });
    root.querySelectorAll('[data-homework-student-view]').forEach((button) => {
      const active = button.dataset.homeworkStudentView === studentState.view;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    root.querySelector('[data-homework-student-filter-empty]').hidden = !query || visible > 0;
  };

  const wait = (duration) => new Promise((resolve) => window.setTimeout(resolve, duration));
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const leaveDuration = reducedMotion ? 0 : 160;
  const enterDuration = reducedMotion ? 0 : 300;
  const adminViewLink = '[data-homework-admin-view-link]';
  let viewRequest;
  let viewRequestId = 0;

  const setViewLoading = (admin, url, loading) => {
    admin.querySelectorAll(adminViewLink).forEach((link) => {
      const isTarget = new URL(link.href, window.location.href).href === url.href;
      link.classList.toggle('is-loading', loading && isTarget);
    });
  };

  const loadHomeworkView = async (href, { pushHistory = true, restoreFocus = false } = {}) => {
    const url = new URL(href, window.location.href);
    const admin = document.querySelector('[data-homework-admin]');
    if (!admin || url.origin !== window.location.origin) {
      window.location.assign(url.href);
      return;
    }

    const requestId = ++viewRequestId;
    viewRequest?.abort();
    const controller = new AbortController();
    viewRequest = controller;
    admin.setAttribute('aria-busy', 'true');
    setViewLoading(admin, url, true);

    try {
      const response = await fetch(url.href, {
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok || response.redirected) throw new Error('Unable to load homework view');

      const pageDocument = new DOMParser().parseFromString(await response.text(), 'text/html');
      const nextAdmin = pageDocument.querySelector('[data-homework-admin]');
      const nextSidebar = nextAdmin?.querySelector('[data-homework-admin-sidebar]');
      const nextPanel = nextAdmin?.querySelector('[data-homework-admin-panel]');
      if (requestId !== viewRequestId) return;
      if (!nextSidebar || !nextPanel) throw new Error('Homework view is unavailable');

      const currentAdmin = document.querySelector('[data-homework-admin]');
      const currentSidebar = currentAdmin?.querySelector('[data-homework-admin-sidebar]');
      const currentPanel = currentAdmin?.querySelector('[data-homework-admin-panel]');
      if (!currentAdmin || !currentSidebar || !currentPanel) throw new Error('Homework view is unavailable');

      currentSidebar.classList.add('is-homework-view-leaving');
      currentPanel.classList.add('is-homework-view-leaving');
      await wait(leaveDuration);
      if (requestId !== viewRequestId) return;

      currentSidebar.replaceWith(nextSidebar);
      currentPanel.replaceWith(nextPanel);
      currentAdmin.dataset.homeworkView = nextAdmin.dataset.homeworkView;
      nextSidebar.classList.add('is-homework-view-entering');
      nextPanel.classList.add('is-homework-view-entering');
      window.setTimeout(() => {
        nextSidebar.classList.remove('is-homework-view-entering');
        nextPanel.classList.remove('is-homework-view-entering');
      }, enterDuration);
      refreshRoster();

      if (pushHistory) window.history.pushState({ homeworkView: url.href }, '', url.href);
      if (restoreFocus) nextSidebar.querySelector(`${adminViewLink}.is-active`)?.focus({ preventScroll: true });
    } catch {
      if (controller.signal.aborted || requestId !== viewRequestId) return;
      window.location.assign(url.href);
    } finally {
      if (requestId === viewRequestId) {
        const currentAdmin = document.querySelector('[data-homework-admin]');
        if (currentAdmin) {
          currentAdmin.setAttribute('aria-busy', 'false');
          setViewLoading(currentAdmin, url, false);
        }
        if (viewRequest === controller) viewRequest = undefined;
      }
    }
  };

  $(document).off('change.homework-main-filter', '[name="filter-form"] select').on(
    'change.homework-main-filter',
    '[name="filter-form"] select',
    function onFilterChange() {
      $(this).closest('[name="filter-form"]').trigger('submit');
    },
  );

  $(document).off(
    'click.homework-main-toggle',
    '[data-homework-student-toggle], [data-homework-assignment-toggle]',
  ).on(
    'click.homework-main-toggle',
    '[data-homework-student-toggle], [data-homework-assignment-toggle]',
    function onToggle() {
      const $trigger = $(this);
      const expanded = $trigger.attr('aria-expanded') === 'true';
      const id = $trigger.attr('aria-controls');
      const details = id ? document.getElementById(id) : undefined;
      if (!details) return;
      $trigger.attr('aria-expanded', String(!expanded));
      details.hidden = expanded;
    },
  );

  $(document).off('click.homework-main-view', adminViewLink).on('click.homework-main-view', adminViewLink, function onViewClick(event) {
    const nonPrimaryPointer = typeof event.button === 'number' && event.button !== 0;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || nonPrimaryPointer) return;
    event.preventDefault();
    if (this.classList.contains('is-active')) return;
    void loadHomeworkView(this.href, { restoreFocus: document.activeElement === this });
  });

  $(window).off('popstate.homework-main').on('popstate.homework-main', () => {
    if (!window.location.pathname.endsWith('/homework')) return;
    void loadHomeworkView(window.location.href, { pushHistory: false });
  });

  $(document).off('input.homework-roster', '[data-homework-roster-search]').on('input.homework-roster', '[data-homework-roster-search]', function onRosterSearch() {
    rosterState.search = this.value;
    refreshRoster();
  });
  $(document).off('click.homework-roster', '[data-homework-roster-filter]').on('click.homework-roster', '[data-homework-roster-filter]', function onRosterFilter() {
    rosterState.filter = this.dataset.homeworkRosterFilter;
    refreshRoster();
  });
  $(document).off('click.homework-roster-clear', '[data-homework-clear-filters]').on('click.homework-roster-clear', '[data-homework-clear-filters]', () => {
    rosterState.search = '';
    rosterState.filter = 'all';
    refreshRoster();
    document.querySelector('[data-homework-roster-search]')?.focus();
  });
  $(document).off('input.homework-student', '[data-homework-student-search]').on('input.homework-student', '[data-homework-student-search]', function onStudentSearch() {
    studentState.search = this.value;
    refreshStudent();
  });
  $(document).off('click.homework-student-view', '[data-homework-student-view]').on('click.homework-student-view', '[data-homework-student-view]', function onStudentView() {
    studentState.view = this.dataset.homeworkStudentView;
    refreshStudent();
  });
  $(document).off('click.homework-student-clear', '[data-homework-student-clear]').on('click.homework-student-clear', '[data-homework-student-clear]', () => {
    studentState.search = '';
    const input = document.querySelector('[data-homework-student-search]');
    if (input) {
      input.value = '';
      input.focus();
    }
    refreshStudent();
  });
  refreshRoster();
  refreshStudent();
});

export default page;
