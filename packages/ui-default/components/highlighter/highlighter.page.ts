import $ from 'jquery';
import { AutoloadPage } from 'vj/misc/Page';
import { i18n, tpl } from 'vj/utils';
import { prepareSamples } from './samples';

const highlighterPage = new AutoloadPage('highlighterPage', () => {
  import('./prismjs').then(({ default: prismjs }) => {
    function runHighlight($container) {
      const selector = '.problem-content [data-fragment-id="problem-description"]';
      $container.find(selector).addBack(selector).add($container.closest(selector)).each((_, statement) => {
        if (!UiContext.pdoc || (UiContext.pdoc.config?.type || 'default') !== 'default') return;
        prepareSamples(statement, !UiContext.homeworkReview && !UiContext.ideMode
          && !UiContext.recordReplay && !!document.getElementById('scratchpad'));
      });
      $container.find('pre code').get().forEach((code) => {
        const language = ($(code).attr('class') || '').trim();
        if (language.includes('line-numbers')) $(code).parent().addClass('line-numbers');
        const m = language.match(/language-([a-z0-9]+)(\|[\d,-]+)/);
        if (m?.[2]) {
          $(code).parent().attr('data-line', m[2].substring(1));
          $(code).attr('class', `language-${m[1]}`);
        }
      });
      prismjs.highlightBlocks($container);
      $container.find('pre code').get().forEach((code) => {
        const $code = $(code);
        const $root = $code.parent().parent();
        const $typo = $code.closest('.richmedia');
        const language = ($(code).attr('class') || '').trim();
        const m = language.match(/language-input([0-9]+)/);
        if (m?.[1]) {
          const id = +m[1];
          if (Number.isSafeInteger(id) && !$root.hasClass('sample')) {
            const $output = ($typo.length ? $typo : $container).find(`pre.language-output${id}`);
            if ($output.length) {
              const $c = $(document.createElement('div')).addClass('row');
              $root.after($c);
              $root.prepend($(tpl`<h2>${i18n('Sample Input')} ${id}</h2>`))
                .addClass('medium-6 columns sample').appendTo($c);
              $output.parent().prepend($(tpl`<h2>${i18n('Sample Output')} ${id}</h2>`))
                .addClass('medium-6 columns sample').appendTo($c);
            }
          }
        }
      });
    }

    runHighlight($('body'));
    $(document).on('vjContentNew', (e) => runHighlight($(e.target)));
  });
});

export default highlighterPage;
