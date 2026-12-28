import $ from 'jquery';
import moment from 'moment';
import AssignSelectAutoComplete from 'vj/components/autocomplete/AssignSelectAutoComplete';
import LanguageSelectAutoComplete from 'vj/components/autocomplete/LanguageSelectAutoComplete';
import ProblemSelectAutoComplete from 'vj/components/autocomplete/ProblemSelectAutoComplete';
import UserSelectAutoComplete from 'vj/components/autocomplete/UserSelectAutoComplete';
import { bindHomeworkProblemPicker } from 'vj/components/homework_problem_picker';
import { confirm } from 'vj/components/dialog';
import { NamedPage } from 'vj/misc/Page';
import { i18n, request } from 'vj/utils';

const page = new NamedPage(['contest_edit', 'contest_create', 'homework_create', 'homework_edit'], (pagename) => {
  if (document.querySelector('[data-homework-queue-compose]')) return;
  UserSelectAutoComplete.getOrConstruct<true>($('[name="maintainer"]'), { multi: true, clearDefaultValue: false });
  if (pagename.startsWith('homework')) {
    const picker = document.querySelector<HTMLElement>('[data-homework-picker]');
    if (picker) bindHomeworkProblemPicker(picker);
    UserSelectAutoComplete.getOrConstruct<true>($('[name="assignedUsers"]'), { multi: true, clearDefaultValue: false });
  } else {
    ProblemSelectAutoComplete.getOrConstruct($('[name="pids"]'), { multi: true, clearDefaultValue: false });
  }
  LanguageSelectAutoComplete.getOrConstruct($('[name=langs]'), { multi: true });
  if (!pagename.startsWith('homework')) {
    AssignSelectAutoComplete.getOrConstruct($('[name="assign"]'), { multi: true });
  }
  const $audience = $('[data-contest-audience]');
  if ($audience.length) {
    const $levels = $audience.find<HTMLInputElement>('[name="targetStudentLevels"]');
    const updateLevelSummary = () => {
      const levels = $levels.filter(':checked').toArray().map((input) => Number(input.value));
      $audience.find('[data-contest-level-all]').attr('aria-pressed', String(!levels.length));
      const summary = levels.length
        ? `仅 ${levels.map((level) => (level === 9 ? 'MAX' : `${level} 级`)).join('、')} 的学员可见`
        : '全部等级的学员均可见';
      $audience.find('[data-contest-level-summary]').text(summary);
    };
    $levels.on('change', updateLevelSummary);
    $audience.find('[data-contest-level-all]').on('click', () => {
      $levels.prop('checked', false);
      updateLevelSummary();
    });
    updateLevelSummary();
  }
  $('[name="rule"]').on('change', () => {
    const rule = $('[name="rule"]').val();
    $('.contest-rule-settings input').attr('disabled', 'disabled');
    $('.contest-rule-settings').hide();
    $(`.contest-rule--${rule} input`).removeAttr('disabled');
    $(`.contest-rule--${rule}`).show();
  }).trigger('change');
  $('[name="beginAtDate"], [name="beginAtTime"], [name="duration"]').on('change', () => {
    const beginAtDate = $('[name="beginAtDate"]').val();
    const beginAtTime = $('[name="beginAtTime"]').val();
    const duration = $('[name="duration"]').val();
    const endAt = moment(`${beginAtDate} ${beginAtTime}`).add(+duration, 'hours').toDate();
    if (endAt) $('[name="endAt"]').val(moment(endAt).format('YYYY-MM-DD HH:mm'));
  });
  $('[name="permission"]').removeAttr('disabled').on('change', () => {
    const type = $('[name="permission"]').val();
    $('[data-perm] input').attr('disabled', 'disabled');
    $('[data-perm]').hide();
    $(`[data-perm="${type}"] input`).removeAttr('disabled');
    $(`[data-perm="${type}"]`).show();
  }).trigger('change');
  if (pagename.endsWith('edit')) {
    let confirmed = false;
    $(document).on('click', '[value="delete"]', (ev) => {
      ev.preventDefault();
      if (confirmed) {
        return request.post('', { operation: 'delete' }).then((res) => {
          window.location.href = res.url;
        });
      }
      const message = `Confirm deleting this ${pagename.split('_')[0]}? Its files and status will be deleted as well.`;
      return confirm(i18n(message)).then((yes) => {
        if (yes) {
          confirmed = true;
          ev.target.click();
        }
      });
    });
    setInterval(() => {
      $('img').each(function () {
        if ($(this).attr('src').startsWith('file://')) {
          $(this).attr('src', $(this).attr('src').replace('file://', './file/'));
        }
      });
    }, 500);
  }
});

export default page;
