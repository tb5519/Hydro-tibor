type Part = { kind: string; id: string; code: HTMLElement };
const fillValues = new WeakMap<HTMLElement, string>();
const displayOnly = new WeakSet<HTMLElement>();
const boundaries = new WeakSet<HTMLElement>();

function identify(code: HTMLElement): Part | null {
  const type = code.className.match(/\blanguage-(input|output)(\d*)\b/i);
  if (type) return { code, kind: type[1].toLowerCase(), id: type[2] };
  if (code.className && !/\blanguage-(?:text|txt|plain|plaintext|none|language)\b/.test(code.className)
    && !(code.classList.contains('language-echarts') && /^\d+\s*$/.test(code.textContent))) return null;
  const pre = code.closest('pre');
  const label = (pre.parentElement.closest('.code-toolbar') || pre).previousElementSibling;
  if (!label || !label.matches('h1,h2,h3,h4,h5,h6,p,strong,b')) return null;
  const text = label.textContent.replace(/[\s:：#【】()[\]（）]/g, '')
    .replace(/^输入输出样例\d+输入$/, '输入').replace(/^例如输入$/, '输入').replace(/^所以输出为$/, '输出');
  const m = text.match(/^(?:(?:样例|示例|样本|sample)(\d*))?(输入|输出|input|output)(?:样例|示例|数据|sample)?(\d*)$/i);
  if (!m) return null;
  return { code, kind: /^(输入|input)$/i.test(m[2]) ? 'input' : 'output', id: m[1] || m[3] };
}

// Empty padding on BOTH edges is a common legacy export error. Never trim
// spaces, internal separators, empty samples or one-sided meaningful newlines.
export function prepareSamples(statement: HTMLElement, canFill: boolean) {
  const pending: Part[] = [];
  const noInput = /无输入|无需输入|不需要输入|没有输入|输入(?:格式|说明)?\s*无(?:\s|$)/.test(statement.textContent);
  const keep = /空行|空白行|空串|空字符串|空的一行|行为空|行可能为空|blank line|empty (?:line|string)/i.test(statement.textContent);
  for (const code of Array.from(statement.querySelectorAll<HTMLElement>('pre > code'))) {
    const part = identify(code);
    if (!part) continue;
    if (part.kind === 'input') {
      pending.push(part);
      continue;
    }
    // Expected output is a reference, never a source of pretest data.
    displayOnly.add(code);
    const inputIndex = pending.map((p) => p.id).lastIndexOf(part.id);
    if (inputIndex < 0) continue;
    const [input] = pending.splice(inputIndex, 1);
    for (const block of [input.code, code]) {
      if (boundaries.has(block)) continue;
      boundaries.add(block);
      const raw = block.textContent;
      if (!keep && raw.startsWith('\n') && raw.endsWith('\n\n') && /\S/.test(raw)) {
        block.textContent = raw.replace(/^\n+/, '').replace(/\n+$/, '\n');
      }
    }
    // Markdown contributes the closing line ending. Preserve an actual blank line.
    const value = input.code.textContent.replace(/\n$/, '');
    if ((noInput && (!value.trim() || /^(无|无输入|无需输入|无输入数据|没有输入|no input)[。.]?$/i.test(value.trim())))
      || (!value && !keep)) {
      displayOnly.add(input.code);
    } else if (canFill) {
      fillValues.set(input.code, value);
    }
  }
}

export function sampleValue(code: HTMLElement) {
  return fillValues.get(code);
}

export function isDisplayOnlySample(code: HTMLElement) {
  return displayOnly.has(code);
}

