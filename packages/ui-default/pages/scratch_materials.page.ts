import { NamedPage } from 'vj/misc/Page';

interface UploadRow {
  file?: File;
  name: HTMLInputElement;
  status: HTMLElement;
  done: boolean;
}

export default new NamedPage('scratch_materials', () => {
  const library = document.querySelector<HTMLElement>('[data-sm-library]');
  if (!library) return;
  const get = <T extends HTMLElement = HTMLElement>(name: string) => library.querySelector<T>(`[data-sm-${name}]`);
  const all = <T extends HTMLElement = HTMLElement>(name: string) => [...library.querySelectorAll<T>(`[data-sm-${name}]`)];
  const find = get<HTMLInputElement>('search');
  const categoryFilter = get<HTMLSelectElement>('category-filter');
  const learner = get<HTMLSelectElement>('learner');
  const types = all<HTMLButtonElement>('kind');
  const more = get<HTMLButtonElement>('more');
  const form = get<HTMLFormElement>('form');
  const assignment = form.querySelector<HTMLSelectElement>('[name=assignmentId]');
  const category = form.querySelector<HTMLInputElement>('[name=category]');
  const radios = [...form.querySelectorAll<HTMLInputElement>('[name=audience]')];
  const recipients = all<HTMLInputElement>('recipient');
  const personName = (input: HTMLInputElement) => input.parentElement.querySelector('span').textContent;
  const people = new Map(recipients.map((item) => [item.value, personName(item)]));
  const ids = (value: string) => value?.split(',').filter(Boolean) || [];
  const tasks = new Map([...assignment.options].map((option) => [option.value, {
    title: option.value ? option.text : '',
    members: option.dataset.scope === 'selected' ? new Set(ids(option.dataset.ids)) : null,
  }]));
  const viewer = get<HTMLDialogElement>('viewer');
  const media = get('media');
  viewer.addEventListener('close', () => media.replaceChildren());
  get('dismiss').onclick = () => viewer.close();
  const cards = all('card').map((card) => {
    const data = card.dataset;
    const task = tasks.get(data.assignment);
    const visibleTo = ids(data.recipients);
    const members = visibleTo.length ? visibleTo.filter((uid) => !task?.members || task.members.has(uid))
      : task?.members ? [...task.members] : null;
    const names = members?.filter((uid) => people.has(uid)).map((uid) => people.get(uid));
    const label = card.querySelector<HTMLElement>('[data-sm-audience]');
    label.textContent = !task ? '请核对关联作业' : !names ? '全体学员' : !names.length ? '暂无可见学员'
      : names.length === 1 ? names[0] : `${names[0]} 等 ${names.length} 人`;
    label.title = names?.join('、') || label.textContent;
    const link = card.querySelector<HTMLElement>('[data-sm-task]');
    link.textContent = task?.title || '—';
    link.title = link.textContent;
    const url = card.querySelector<HTMLAnchorElement>('[data-sm-download]').href;
    const image = card.querySelector<HTMLImageElement>('[data-sm-image]');
    if (image) {
      image.onload = () => image.classList.add('is-ready');
      image.onerror = () => image.remove();
    }
    for (const button of card.querySelectorAll<HTMLButtonElement>('[data-sm-preview]')) {
      button.onclick = () => {
        const file = data.type === 'image' ? document.createElement('img') : document.createElement('audio');
        viewer.querySelector('h2').textContent = data.title;
        file.onerror = () => { media.textContent = '暂时无法预览，请下载后查看。'; };
        if (file instanceof HTMLAudioElement) file.controls = true;
        else file.alt = data.title;
        media.replaceChildren(file);
        viewer.showModal();
        file.src = url;
        if (file instanceof HTMLAudioElement) file.play().catch(() => {});
      };
    }
    const text = [data.title, data.file, data.category, task?.title].join(' ').toLowerCase();
    return { card, text, data, url, image, task, members };
  });
  type Card = typeof cards[number];
  let kind = '';
  let shown = 24;
  function filter(reset = true) {
    if (reset) shown = 24;
    const query = find.value.trim().toLowerCase();
    let matches = 0;
    const totals = new Map<string, number>();
    for (const { card, text, data, url, image, task, members } of cards) {
      const hit = text.includes(query) && (!categoryFilter.value || categoryFilter.value === data.category)
        && (!learner.value || (task && (!members || members.includes(learner.value))));
      if (hit) {
        totals.set('', (totals.get('') || 0) + 1);
        totals.set(data.type, (totals.get(data.type) || 0) + 1);
      }
      const matchesFilter = hit && (!kind || kind === data.type);
      if (matchesFilter) matches++;
      card.hidden = !matchesFilter || matches > shown;
      if (!card.hidden && image && !image.hasAttribute('src')) image.src = url;
    }
    for (const tab of types) {
      tab.setAttribute('aria-pressed', String(kind === tab.dataset.smKind));
      tab.querySelector('small').textContent = String(totals.get(tab.dataset.smKind) || 0);
    }
    get('empty').hidden = !!matches;
    more.hidden = matches <= shown;
    more.textContent = `显示更多（还有 ${matches - shown} 份）`;
  }
  for (const tab of types) tab.onclick = () => { kind = tab.dataset.smKind; filter(); };
  find.oninput = categoryFilter.onchange = learner.onchange = () => filter();
  more.onclick = () => { shown += 24; filter(false); };
  if (get('reset')) get('reset').onclick = () => {
    kind = ''; find.value = ''; categoryFilter.value = ''; learner.value = ''; filter();
  };
  filter();

  const dialog = get<HTMLDialogElement>('dialog');
  const confirm = get<HTMLDialogElement>('confirm');
  const files = get<HTMLInputElement>('files');
  const queue = get('queue');
  const submit = get<HTMLButtonElement>('submit');
  const search = get<HTMLInputElement>('find');
  const error = get('error');
  const remove = get<HTMLButtonElement>('remove');
  let editing: Card | null = null;
  let rows: UploadRow[] = [];
  let busy = false;
  let changed = false;
  const notice = (message = '') => { error.hidden = !message; error.textContent = message; };
  const restricted = () => radios.some((radio) => radio.value === 'selected' && radio.checked);
  const chosen = () => recipients.filter((r) => r.checked && !r.disabled && restricted());
  const updateScope = () => {
    const task = tasks.get(assignment.value);
    const specific = restricted();
    const q = search.value.toLowerCase().trim();
    get('all').textContent = task?.members ? '作业接收人' : '全体学员';
    get('picker').hidden = !specific;
    let available = 0;
    let visible = 0;
    for (const input of recipients) {
      input.disabled = !!task?.members && !task.members.has(input.value);
      if (!input.disabled) available++;
      const label = input.parentElement;
      label.hidden = input.disabled || !label.dataset.smPerson.toLowerCase().includes(q);
      if (!label.hidden) visible++;
    }
    get('none').hidden = !!visible;
    const selected = chosen();
    const summary = get('summary');
    summary.textContent = specific
      ? (selected.length ? `已选 ${selected.length} 人 · ${selected.map(personName).join('、')}` : '请选择至少一位学员')
      : (task?.members ? `仅关联作业的 ${available} 位学员可见` : `全班可见 · 当前 ${available} 位学员`);
    submit.disabled = busy || !rows.some((row) => !row.done) || (specific && !selected.length);
    if (!busy) submit.textContent = editing ? '保存修改' : changed ? '重试未成功的文件' : `上传并发送${rows.length > 1 ? ' · ' + rows.length : ''}`;
  };
  assignment.addEventListener('change', () => {
    // Unlinking a private assignment must not silently publish its files to the whole class.
    if (editing?.task?.members && assignment.value !== editing.data.assignment
      && !restricted() && !ids(editing.data.recipients).length) {
      radios.find((radio) => radio.value === 'selected').checked = true;
      for (const input of recipients) input.checked = editing.task.members.has(input.value);
      notice('已保留原作业的接收学员，请核对可见范围。');
    }
  });
  form.addEventListener('change', (e) => {
    if (e.target !== files) updateScope();
  });
  search.oninput = updateScope;
  search.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
  function addRow(title: string, file?: File) {
    const line = document.createElement('div');
    const name = document.createElement('input');
    name.type = 'text'; name.value = title; name.maxLength = 120; name.required = true;
    name.dataset.smName = ''; name.setAttribute('aria-label', '素材名称');
    const status = document.createElement('small');
    status.textContent = file?.name || editing?.data.file;
    const row: UploadRow = { name, file, status, done: false };
    rows.push(row);
    const info = document.createElement('div');
    info.append(name, status);
    line.append(info);
    if (file) {
      const discard = document.createElement('button');
      discard.type = 'button';
      discard.textContent = editing ? '撤销替换' : '移除';
      discard.onclick = () => {
        if (busy || row.done) return;
        rows = rows.filter((item) => item !== row);
        line.remove();
        if (editing) addRow(name.value);
        updateScope();
      };
      line.append(discard);
    }
    queue.append(line);
  }
  function selectFiles(list: File[]) {
    if (busy || !list.length) return;
    notice();
    if (editing && list.length > 1) return notice('替换素材时只能选择一个文件。');
    if (list.length + (editing ? 0 : rows.length) > 20) return notice('一次最多选择 20 个文件，请分批上传。');
    const invalid = list.find((f) => !f.size || f.size > 20 * 1024 * 1024 || !/\.(sb3|png|jpe?g|gif|webp|mp3|wav|ogg|pdf|txt)$/i.test(f.name));
    if (invalid) return notice(`「${invalid.name}」为空、格式不支持或大于 20 MB，请重新选择。`);
    if (editing) {
      const title = rows[0].name.value;
      rows = []; queue.replaceChildren(); addRow(title, list[0]);
    } else {
      for (const file of list) {
        if (rows.some((r) => r.file?.name === file.name && r.file.size === file.size && r.file.lastModified === file.lastModified)) continue;
        addRow((file.name.replace(/\.[^.]+$/, '').trim() || file.name).slice(0, 120), file);
      }
    }
    updateScope();
  }
  files.onchange = () => { selectFiles([...files.files]); files.value = ''; };
  function openEditor(card: Card | null = null) {
    if (busy || dialog.open) return;
    editing = card; changed = false;
    form.reset(); rows = []; queue.replaceChildren(); notice();
    const data = card?.data;
    dialog.querySelector('h2').textContent = card ? '编辑与分发' : '上传素材';
    remove.hidden = !card;
    files.multiple = !card;
    get('prompt').textContent = card ? '替换文件（可选）' : '拖入文件，或点击选择';
    category.value = data?.category || categoryFilter.value;
    const selected = card ? ids(data.recipients) : learner.value ? [learner.value] : [];
    assignment.value = data?.assignment || '';
    for (const radio of radios) radio.checked = radio.value === (selected.length ? 'selected' : 'all');
    for (const input of recipients) input.checked = selected.includes(input.value);
    if (card) addRow(data.title);
    updateScope();
    if (selected.length !== chosen().length) notice('原名单中有学员已退出课堂或不在作业范围内，请核对当前可见范围。');
    dialog.showModal();
    get('drop').parentElement.scrollTop = 0;
  }
  for (const add of all('new')) add.onclick = () => openEditor();
  for (const card of cards) card.card.querySelector<HTMLButtonElement>('[data-sm-edit]').onclick = () => openEditor(card);
  for (const close of all('close')) close.onclick = () => { if (!busy) dialog.close(); };
  dialog.oncancel = (event) => { if (busy) event.preventDefault(); };
  dialog.onclose = () => {
    rows = []; queue.replaceChildren();
    if (changed) location.reload();
  };
  const mask = get('mask');
  const fileDrag = (e: DragEvent) => e.dataTransfer?.types.includes('Files');
  document.addEventListener('dragover', (e) => {
    if (!fileDrag(e) || !library.isConnected) return;
    e.preventDefault();
    if (!busy && !dialog.open && !confirm.open && !viewer.open) mask.hidden = false;
  });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) mask.hidden = true; });
  document.addEventListener('drop', (e) => {
    if (!fileDrag(e) || !library.isConnected) return;
    e.preventDefault(); mask.hidden = true;
    if (busy || confirm.open || viewer.open) return;
    if (!dialog.open) openEditor();
    selectFiles([...e.dataTransfer.files]);
  });

  function lock(value: boolean) {
    busy = value;
    get<HTMLButtonElement>('keep').disabled = value;
    get<HTMLButtonElement>('delete').disabled = value;
    for (const el of form.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('input,select,button')) {
      el.disabled = value || !!el.closest('[data-uploaded]');
    }
    if (!value) updateScope();
  }
  async function save(url: string, body: FormData) {
    if (new URL(url, location.href).origin !== location.origin) throw new Error('素材地址无效，请刷新页面。');
    body.set('materialResponse', 'json');
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 120000);
    try {
      const response = await fetch(url, { method: 'POST', credentials: 'same-origin', signal: controller.signal,
        body, headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' } });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) {
        throw new Error(result?.error?.params?.join(' ') || result?.error?.message || '保存失败，请检查网络或登录状态。');
      }
    } catch (err) {
      if (controller.signal.aborted) throw new Error('等待超时，请先核对素材列表，避免重复上传。');
      throw err;
    } finally {
      window.clearTimeout(timeout);
    }
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const pending = rows.filter((row) => !row.done);
    if (!pending.length) return notice('请先选择素材文件。');
    if (pending.some((row) => !row.name.value.trim())) return notice('请填写素材名称。');
    if (!assignment.selectedOptions.length) return notice('关联作业已失效，请重新选择。');
    const audience = restricted() ? 'selected' : 'all';
    const to = chosen().map((r) => r.value);
    if (audience === 'selected' && !to.length) return notice('请先选择接收素材的学员。');
    if (to.length > 500) return notice('指定学员一次最多可选 500 人。');
    notice(); lock(true);
    let failures = 0;
    for (const [index, row] of pending.entries()) {
      submit.textContent = editing ? '保存中…' : `上传中 ${index + 1} / ${pending.length}`;
      const body = new FormData();
      body.set('title', row.name.value.trim()); body.set('category', category.value.trim() || '未分类');
      body.set('assignmentId', assignment.value); body.set('audience', audience); body.set('recipientIds', to.join(','));
      if (row.file) body.set('file', row.file);
      try {
        await save(editing?.data.editUrl || form.action, body);
        row.done = true; changed = true;
        row.status.textContent = '已保存';
        row.name.parentElement.parentElement.dataset.uploaded = '';
      } catch (err) {
        failures++;
        row.status.textContent = err.message;
        row.status.dataset.failed = 'true';
      }
    }
    if (!failures) { location.reload(); return; }
    lock(false);
    notice(`${failures} 份素材保存失败，请检查标记的文件后重试。`);
  };
  remove.onclick = () => {
    if (!editing || busy) return;
    get('delete-name').textContent = editing.data.title;
    get('delete-error').hidden = true;
    confirm.showModal();
  };
  get('keep').onclick = () => confirm.close();
  confirm.oncancel = (event) => { if (busy) event.preventDefault(); };
  get('delete').onclick = async () => {
    if (!editing || busy) return;
    lock(true);
    const body = new FormData();
    body.set('operation', 'delete');
    try {
      await save(editing.data.editUrl, body);
      location.reload();
    } catch (err) {
      lock(false);
      get('delete-error').textContent = err.message;
      get('delete-error').hidden = false;
    }
  };
});
