// node --test test/sample-pretest.cjs (Node 24)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { prepareSamples, sampleValue } = require('../packages/ui-default/components/highlighter/samples.ts');
const pre = (kind, text) => '<pre><code class="language-' + kind + '">' + text + '</code></pre>';
function render(markup, enabled = true) {
  const body = new JSDOM(markup).window.document.body;
  prepareSamples(body, enabled);
  prepareSamples(body, enabled);
  const blocks = Array.from(body.querySelectorAll('pre > code'));
  return [blocks.map(sampleValue), blocks.map((block) => block.textContent)];
}

test('T9015: remove symmetric export padding without copying the answer', () => {
  assert.deepEqual(render('<h3>输入</h3>' + pre('text', '\nlevel\n\n') + '<h3>输出</h3>' + pre('text', '\nYes\n\n')),
    [['level', 'level'], ['level\n', 'Yes\n']]);
});
test('P1080: preserve lines and match paired plain blocks', () => {
  const sample = '3\nlevel\nabc\nabba';
  assert.deepEqual(render('<h2>样例 1 输入</h2>' + pre('plain', sample + '\n')
    + '<h2>样例 1 输出</h2>' + pre('plain', 'yes\nno\nyes\n'))[0], [sample, sample]);
});
test('numbered examples use the same ID, never a program, unpaired output or explanation', () => {
  assert.deepEqual(render(pre('cpp', 'return;') + pre('input1', 'x\n') + pre('input2', '  x \n\n y\n')
    + pre('output1', 'a\n') + pre('output2', 'b\n') + pre('output3', 'c\n') + '<p>说明</p>' + pre('text', 'x'))[0],
  [undefined, 'x', '  x \n\n y', 'x', '  x \n\n y', undefined, undefined]);
});
test('blank rows, single-sided spacing, literal spaces and empty input are significant', () => {
  for (const value of ['\n', '\na\n\n', '   ', '  abc ', 'a\n\nb', '']) {
    assert.deepEqual(render('<p>包括空行</p>' + pre('input1', value + '\n') + pre('output1', '\nA\n\n')),
      [[value, value], [value + '\n', '\nA\n\n']]);
  }
  assert.equal(render(pre('input1', '\nx\n') + pre('output1', '\ny\n'))[0][0], '\nx');
});
test('no-input statements and review mode', () => {
  assert.deepEqual(render('<p>无输入。</p><h3>样例输出1</h3>' + pre('text', '25\n'))[0], ['']);
  assert.deepEqual(render(pre('input1', '7\n') + pre('output1', '1\n'), false)[0], [undefined, undefined]);
});

