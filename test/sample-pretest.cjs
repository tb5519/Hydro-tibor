// node --test test/sample-pretest.cjs (Node 24)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { isDisplayOnlySample, prepareSamples, sampleValue } = require('../packages/ui-default/components/highlighter/samples.ts');
const pre = (kind, text) => '<pre><code class="language-' + kind + '">' + text + '</code></pre>';
function render(markup, enabled = true) {
  const body = new JSDOM(markup).window.document.body;
  prepareSamples(body, enabled);
  prepareSamples(body, enabled);
  const blocks = Array.from(body.querySelectorAll('pre > code'));
  const values = blocks.map(sampleValue);
  const displays = blocks.map(isDisplayOnlySample);
  assert.ok(values.every((value, i) => value === undefined || !displays[i]));
  return [values, blocks.map((block) => block.textContent), displays];
}

test('P1069: only the two input blocks offer an action; outputs have no copy action', () => {
  const example = (n, word, answer) => '<h3>样例 ' + n + ' 输入</h3>' + pre('text', word + '\n')
    + '<h3>样例 ' + n + ' 输出</h3>' + pre('text', answer + '\n');
  const [values, , displays] = render(example(1, 'quickly', 'quick') + example(2, 'bring', 'br'));
  assert.deepEqual(values, ['quickly', undefined, 'bring', undefined]);
  assert.deepEqual(displays, [false, true, false, true]);
});

test('T9015: remove symmetric export padding without copying the answer', () => {
  assert.deepEqual(render('<h3>输入</h3>' + pre('text', '\nlevel\n\n') + '<h3>输出</h3>' + pre('text', '\nYes\n\n')),
    [['level', undefined], ['level\n', 'Yes\n'], [false, true]]);
});
test('P1080: preserve lines and match paired plain blocks', () => {
  const sample = '3\nlevel\nabc\nabba';
  assert.deepEqual(render('<h2>样例 1 输入</h2>' + pre('plain', sample + '\n')
    + '<h2>样例 1 输出</h2>' + pre('plain', 'yes\nno\nyes\n'))[0], [sample, undefined]);
});
test('numbered examples use the same ID, never a program, unpaired output or explanation', () => {
  const [values, , displays] = render(pre('cpp', 'return;') + pre('input1', 'x\n') + pre('input2', '  x \n\n y\n')
    + pre('output1', 'a\n') + pre('output2', 'b\n') + pre('output3', 'c\n') + '<p>说明</p>' + pre('text', 'x'));
  assert.deepEqual(values, [undefined, 'x', '  x \n\n y', undefined, undefined, undefined, undefined]);
  assert.deepEqual(displays, [false, false, false, true, true, true, false]);
});
test('blank rows, single-sided spacing, literal spaces and empty input are significant', () => {
  for (const value of ['\n', '\na\n\n', '   ', '  abc ', 'a\n\nb', '']) {
    assert.deepEqual(render('<p>包括空行</p>' + pre('input1', value + '\n') + pre('output1', '\nA\n\n')),
      [[value, undefined], [value + '\n', '\nA\n\n'], [false, true]]);
  }
  assert.equal(render(pre('input1', '\nx\n') + pre('output1', '\ny\n'))[0][0], '\nx');
});
test('no-input statements and review mode', () => {
  assert.deepEqual(render('<p>无输入。</p><h3>样例输出1</h3>' + pre('text', '25\n')),
    [[undefined], ['25\n'], [true]]);
  for (const placeholder of ['', '\n', '无\n', '无输入\n']) {
    const [values, , displays] = render('<p>本题没有输入</p>' + pre('input1', placeholder) + pre('output1', '25\n'));
    assert.deepEqual(values, [undefined, undefined]);
    assert.deepEqual(displays, [true, true]);
  }
  assert.deepEqual(render(pre('input1', '7\n') + pre('output1', '1\n'), false)[0], [undefined, undefined]);
});

