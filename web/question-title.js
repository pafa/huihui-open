import {questionBody} from './question-body.js';

export function notebookTitleText(item) {
  const source = item.batchSource;
  const raw = (source ? item.question : item.recognizedQuestion || item.question) || '';
  const stem = questionBody(raw, source?.number);
  if (!stem) return source ? '查看题干原图' : '图片题';
  if (!item.recognizedQuestion || source) return stem;
  const withoutHeader = stem.replace(/^【图[0-9０-９]+】[ \t]*(?:\r?\n)?/, '')
    .replace(/^(?=[^\n]{0,50}(?:年级|高[一二三]|初[一二三]|学期|期中|期末|月考|数学|物理|化学|语文|英语))[^，。！？：:；;？\n]{1,64}(?:试卷|测试卷|练习卷|作业单)[ \t]*\r?\n/, '');
  return withoutHeader.trimStart() || stem;
}

// Match a printed blank only when the source points to exactly one place.
export function targetBlank(text, number) {
  const key = String(number || '').normalize('NFKC').trim();
  if (!/^\d{1,4}$/.test(key) || !text.includes('___')) return null;
  const blanks = [...text.matchAll(/_{3,}[ \t]*([0-9０-９]{1,4})[ \t]*_{3,}/g)];
  const matching = blanks.filter(m => m[1].normalize('NFKC') === key);
  return matching.length === 1 ? matching[0] : null;
}

// For a shared passage use the original sentence around this blank, never a generated summary.
export function readingExcerpt(stem, number) {
  const blank = targetBlank(stem, number);
  if (!blank || /[`$\\*]/.test(stem)) {
    // Keep partial option rows and section point totals out of compact previews.
    const excerpt = stem.replace(/^[^。？！\n]{0,24}[（(]共\s*\d+\s*小题[，,；;][^()（）\n]{1,32}分[）)]\s*\n(?=\S)/, '');
    const first = excerpt.search(/\n(?:\*\*)?[AＡ][.．]/);
    if (first > 0 && /[ \t　\n](?:\*\*)?[BＢ][.．]/.test(excerpt.slice(first))) {
      return excerpt.slice(0, first).trimEnd();
    }
    return excerpt;
  }
  const left = stem.slice(0, blank.index);
  const right = stem.slice(blank.index + blank[0].length);
  const before = left.split(/(?:\n|[。！？]|[.!?]\s+)/).at(-1);
  const after = right.match(/^[^\n]*?(?:[。！？]|[.!?](?=\s|$)|$|\n)/)?.[0] || '';
  const lead = before.length > 34 ? '…' + before.slice(-34).replace(/^\S*\s+/, '') : before;
  return (lead + blank[0] + after).trim();
}

const symbols = {triangle: '△', angle: '∠', perp: '⊥', parallel: '∥', times: '×', div: '÷', pi: 'π', neq: '≠', leq: '≤', geq: '≥', pm: '±'};
const withSymbols = text => text.replace(/\\([a-zA-Z]+)\b/g, (command, name) => symbols[name] ?? command);

export function readableEquation(tex) {
  const simple = withSymbols(tex);
  return /[\\{}_^]/.test(simple) ? '公式' : simple;
}

function shortTitle(text, multiline = false) {
  const clean = text.trim().replace(/^#{1,6}\s+/, '').replace(/\r\n?/g, '\n');
  const line = multiline ? clean : clean.replace(/\s+/g, ' ');
  // Keep formulas whole in both the sidebar label and the multiline notebook preview.
  const equations = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;
  let output = '', length = 0, end = 0, finished = false;
  function appendText(chunk) {
    let value = withSymbols(chunk);
    const sentence = /[。？！?]/g;
    if (multiline) {
      const budget = Math.max(0, 3 - (output.match(/\n/g)?.length || 0));
      const lines = value.split('\n');
      if (lines.length > budget) {
        value = lines.slice(0, budget).join('\n');
        finished = true;
      }
    }
    for (const stop of value.matchAll(sentence)) {
      if (!multiline && length + stop.index >= 9) {
        value = value.slice(0, stop.index + 1);
        finished = true;
        break;
      }
    }
    if (length + value.length > 84) {
      output += value.slice(0, 84 - length) + '…';
      finished = true;
    } else {
      output += value;
      length += value.length;
    }
  }
  for (const match of line.matchAll(equations)) {
    appendText(line.slice(end, match.index));
    if (finished) return multiline && !output.endsWith('…') ? output.trimEnd() + '…' : output;
    const tex = match.slice(1).find(Boolean).trim();
    const width = Math.min(tex.length, 24);
    if (length + width > 84) return output + '…';
    output += '\\(' + tex + '\\)';
    length += width;
    end = match.index + match[0].length;
  }
  appendText(line.slice(end));
  return finished && multiline && !output.endsWith('…') ? output.trimEnd() + '…' : output;
}

// Compare siblings before filtering or pagination, using only the printed source and stem.
export function notebookParts(items) {
  const groups = new Map();
  const parts = new Map();
  for (const item of items) {
    const source = item.batchSource;
    if (!source?.id || !source.number) continue;
    const number = source.number.normalize('NFKC').trim();
    const part = /(?:\(\s*([\d一二三四五六七八九十]+)\s*\)|第\s*([\d一二三四五六七八九十]+)\s*(?:小问|问))$/.exec(number);
    const stem = notebookTitleText(item);
    const parent = part ? number.slice(0, part.index).trim() : '';
    const key = JSON.stringify([source.id, parent, parent ? '' : shortTitle(stem)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({id:item.id, stem, number, part:part?.[1] || part?.[2]});
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // A common lead-in may have pushed the actual subquestion past the two-line preview.
    // Skip entire TeX spans when looking for sentence boundaries.
    const [first] = group;
    const boundaries = /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$[^$\n]+\$|[。！？!?]\s*|\.\s+(?=[A-Z])|\n+/g;
    let commonLength = first.stem.length;
    for (const {stem} of group.slice(1)) {
      let i = 0;
      while (i < commonLength && first.stem[i] === stem[i]) i++;
      commonLength = i;
    }
    let sharedEnd = 0;
    for (const match of first.stem.matchAll(boundaries)) {
      if (/^[\\$]/.test(match[0])) continue;
      const end = match.index + match[0].length;
      if (end > commonLength || end === commonLength && group.some(row => !row.stem.slice(end).trim())) break;
      sharedEnd = end;
    }
    const counts = new Map();
    for (const row of group) {
      row.tail = row.stem.slice(sharedEnd).trimStart();
      // A long shared opening can fill both lines on a phone.
      row.preview = shortTitle(row.tail).slice(0, 24);
      counts.set(row.preview, (counts.get(row.preview) || 0) + 1);
    }
    for (const row of group) {
      if (counts.get(row.preview) === 1 && sharedEnd) {
        parts.set(row.id, {title:row.tail});
      } else if (counts.get(row.preview) > 1) {
        const label = row.part ? '第 ' + row.part + ' 小问'
          : /^\d+$/.test(row.number) ? '第 ' + row.number + ' 题' : row.number;
        parts.set(row.id, {label});
      }
    }
  }
  return parts;
}

// A sidebar label is plain text so opening the workspace never needs a math renderer.
export function conversationTitle(raw) {
  return shortTitle(raw).replace(/\\\((.*?)\\\)/g, (_, tex) => {
    const simple = withSymbols(tex);
    return /[\\{}]/.test(simple) ? '公式' : simple;
  }).replace(/\*\*/g, '');
}

// Titles are inline content, including when the first token looks like a Markdown list.
export function questionTitle(raw, renderInline) {
  return renderInline(shortTitle(raw, true));
}
