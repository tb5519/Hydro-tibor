import $ from 'jquery';
import { ConfirmDialog } from 'vj/components/dialog';
import { bindHomeworkProblemPicker } from 'vj/components/homework_problem_picker';
import { NamedPage } from 'vj/misc/Page';
import { i18n, request, tpl } from 'vj/utils';

function bindQueueComposer(form: HTMLFormElement) {
  const picker = form.querySelector<HTMLElement>('[data-homework-picker]');
  const chips = form.querySelector<HTMLElement>('[data-homework-selected]');
  const roster = Array.from(form.querySelectorAll<HTMLLabelElement>('[data-homework-student]'));
  const recipients = roster.map((row) => row.querySelector<HTMLInputElement>('[data-homework-recipient]')!);
  const assigned = form.querySelector<HTMLInputElement>('[name="assignedUsers"]')!;
  const search = form.querySelector<HTMLInputElement>('[data-homework-student-search]');
  const noStudents = form.querySelector<HTMLElement>('[data-homework-no-students]');
  const summary = form.querySelector<HTMLElement>('[data-homework-selection-summary]')!;
  const submit = form.querySelector<HTMLButtonElement>('[data-homework-add]')!;

  function updateSelection() {
    const selected = recipients.filter((input) => input.checked);
    const problems = chips?.childElementCount || 0;
    assigned.value = selected.map((input) => input.value).join(',');
    submit.disabled = !problems || !selected.length;
    summary.textContent = `已选 ${selected.length} 位学员 · ${problems} 道题`;
  }

  form.addEventListener('change', updateSelection);
  search?.addEventListener('input', () => {
    const term = search.value.trim().toLowerCase();
    for (const row of roster) row.hidden = !row.dataset.homeworkStudent!.toLowerCase().includes(term);
    if (noStudents) noStudents.hidden = roster.some((row) => !row.hidden);
  });
  search?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
  });
  if (picker) bindHomeworkProblemPicker(picker);
  updateSelection();
}

export default new NamedPage(['homework_create', 'homework_edit'], (pagename) => {
  const composer = document.querySelector<HTMLFormElement>('[data-homework-queue-compose]');
  if (composer) {
    bindQueueComposer(composer);
    return;
  }
  if (pagename !== 'homework_edit') return;
  let confirmed = false;
  $(document).on('click', '[value="delete"]', (ev) => {
    ev.preventDefault();
    if (confirmed) {
      return request.post('', { operation: 'delete' }).then((res) => {
        window.location.href = res.url;
      });
    }
    const message = 'Confirm deleting this homework? Its files and status will be deleted as well.';
    return new ConfirmDialog({
      $body: tpl.typoMsg(i18n(message)),
    }).open().then((action) => {
      if (action !== 'yes') return;
      confirmed = true;
      ev.target.click();
    });
  });
});
