// Render model text with raw HTML and external embeds disabled. Equations use native MathML.
import { readableEquation, targetBlank } from './question-title.js';
const parserURL = new URL('./vendor/marked-18.0.9.js', import.meta.url);
// A failed module graph is cached for the document lifetime in some browsers.
parserURL.search = new URL(import.meta.url).search;
const { Marked } = await import(parserURL.href);

const esc = text => String(text).replace(/[&<>"']/g, x => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
const delimiters = [
  ['block', /^\$\$([\s\S]+?)\$\$/], ['block', /^\\\[([\s\S]+?)\\\]/],
  ['inline', /^\\\(([\s\S]+?)\\\)/], ['inline', /^\$(?!\s|\d[^$\n]*\s\$(?=\S[^$\n]*\$))((?:\\.|[^$\\\n])+?)\$(?!\d)/]
];
const equationsInProse = new RegExp(delimiters.map(([, pattern]) => pattern.source.slice(1)).join('|'), 'g');
let mathLoading, mathFailed = false, observing = false, mathAttempt = 0;

function mathIssue() {
  const panels = new Set();
  for (const node of document.querySelectorAll('.math-source:not([data-typeset])')) {
    const panel = node.closest('#detail,#book,#trash,#exam,#homework');
    if (!panel || panels.has(panel)) continue;
    panels.add(panel);
    if (panel.querySelector('[data-math-notice]')) continue;
    const area = node.closest('.study-prose,.student-question,.rv-recap-main,.batch-item') || panel.querySelector('.study-heading');
    if (!area) continue;
    const notice = document.createElement('div');
    notice.className = 'study-retry';
    notice.setAttribute('role','status');
    notice.dataset.mathNotice = '';
    notice.append('公式排版暂时无法加载。 ');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'study-quiet';
    button.textContent = '重试公式排版';
    button.onclick = () => {
      if (mathLoading) return;
      mathFailed = false;
      mathAttempt++;
      button.textContent = '正在恢复公式…';
      button.setAttribute('aria-disabled','true');
      loadMath();
    };
    notice.append(button);
    area.after(notice);
  }
}

// Preserve the original MathML for a wider window. Never split a fraction,
// exponent, radical, ordered pair or a row of a system of equations.
const wrapped = new WeakMap();
const operators = new Set(['=', '+', '−', '<', '>', '≤', '≥', '⩽', '⩾', '≠', '≈', '⇒', '⇔', '→']);
function wrapEquation(node) {
  const row = node.querySelector('math > semantics > mrow');
  if (!row) return;
  const terms = [];
  let term = [];
  const fences = [];
  for (const symbol of row.children) {
    const op = symbol.localName === 'mo' ? symbol.textContent.trim() : '';
    // In (a+b)^2 the closing parenthesis can be the base of msup.
    const base = /^(msup|msub|msubsup)$/.test(symbol.localName) && symbol.firstElementChild;
    const fence = base?.localName === 'mo' ? base.textContent.trim() : op;
    if (['(', '[', '{', '（'].includes(fence)) fences.push(fence);
    if ([')', ']', '}', '）'].includes(fence) && !fences.pop()) return;
    if (!fences.length && term.length && operators.has(op)
        && (term.at(-1).localName !== 'mo' || /[)\]}）]/.test(term.at(-1).textContent))) {
      terms.push(term);
      term = [];
    }
    term.push(symbol);
    if (op === ',' && symbol.nextElementSibling && (!fences.length || (fences.length === 1 && fences[0] === '{'))) {
      terms.push(term);
      term = [];
    }
  }
  if (!terms.length || fences.length || !term.length) return;
  terms.push(term);
  const next = node.nextSibling;
  const stop = !node.classList.contains('block-math') && next?.nodeType === 3 && /^[，。；：！？、]/.exec(next.data)?.[0];
  wrapped.set(node, {width:node.scrollWidth, root:node.firstElementChild, row, terms, next, stop});
  const parts = document.createDocumentFragment();
  for (const symbols of terms) {
    const math = document.createElementNS('http://www.w3.org/1998/Math/MathML', 'math');
    if (node.classList.contains('block-math')) math.setAttribute('displaystyle', 'true');
    math.append(...symbols);
    parts.append(math);
  }
  // Keep the sentence punctuation with the last term, not alone on a new line.
  if (stop) {
    const ending = document.createElementNS('http://www.w3.org/1998/Math/MathML', 'mtext');
    ending.setAttribute('data-stop', '');
    ending.textContent = stop;
    parts.lastChild.append(ending);
    next.deleteData(0, 1);
  }
  node.replaceChildren(parts);
  node.classList.add('math-lines');
}

let layout;
function fitEquations(entries) {
  for (const {target:el} of entries) {
    if (!el.clientWidth) continue;
    const original = wrapped.get(el);
    if (original && el.clientWidth >= original.width) {
      for (const term of original.terms) original.row.append(...term);
      if (original.stop) original.next.insertData(0, original.stop);
      el.replaceChildren(original.root);
      el.classList.remove('math-lines');
      wrapped.delete(el);
    } else if (!original && el.scrollWidth > el.clientWidth + 2) wrapEquation(el);
    const wide = el.scrollWidth > el.clientWidth + 2;
    el.classList.toggle('math-wide', wide);
    if (wide && !el.closest('button,a,summary')) {
      el.tabIndex = 0;
      el.setAttribute('aria-label', '长公式，可横向滑动查看');
    } else if (el.hasAttribute('aria-label')) {
      el.removeAttribute('tabindex');
      el.removeAttribute('aria-label');
    }
  }
}

function refreshMath() {
  if (mathFailed) { mathIssue(); return; }
  if (!window.katex) return;
  for (const notice of document.querySelectorAll('[data-math-notice]')) {
    if (notice.contains(document.activeElement)) {
      const math = notice.closest('#detail,#book,#trash,#exam,#homework')?.querySelector('.math-source');
      if (math) { math.tabIndex = -1; math.focus({preventScroll:true}); }
    }
    notice.remove();
  }
  for (const node of document.querySelectorAll('.math-source')) {
    layout?.observe(node);
    if (node.dataset.typeset) continue;
    node.dataset.typeset = 'true';
    window.katex.render(node.dataset.tex, node, {output:'mathml', displayMode:node.classList.contains('block-math'), throwOnError:false, trust:false,
      strict: code => code === 'unicodeTextInMathMode' ? 'ignore' : 'warn'});
    // Native MathML may measure KaTeX's relative mpadded width as an absolute
    // width, clipping reaction conditions above a chemistry arrow.
    for (const label of node.querySelectorAll('mover > mo[minsize] + mpadded[width^="+"], munderover > mo[minsize] ~ mpadded[width^="+"]')) {
      label.replaceWith(...label.childNodes);
    }
  }
}

function loadMath() {
  if (!observing) {
    observing = true;
    if (window.ResizeObserver) layout = new ResizeObserver(fitEquations);
    new MutationObserver(changes => {
      if (layout) for (const change of changes) for (const el of change.removedNodes) {
        if (el.nodeType !== 1 || el.isConnected) continue;
        if (el.matches('.math-source')) layout.unobserve(el);
        el.querySelectorAll('.math-source').forEach(n => layout.unobserve(n));
      }
      if (changes.some(change => [...change.addedNodes].some(el => el.nodeType === 1 &&
          (el.matches('.math-source') || el.querySelector('.math-source'))))) refreshMath();
    }).observe(document.body,{childList:true,subtree:true});
  }
  if (mathLoading || mathFailed || window.katex) return;
  const script = document.createElement('script');
  const url = new URL('./vendor/katex-0.16.47.min.js', import.meta.url);
  if (mathAttempt) url.searchParams.set('retry',String(mathAttempt));
  script.src = url.href;
  mathLoading = true;
  script.onload = () => { mathLoading = false; refreshMath(); };
  script.onerror = () => {
    script.remove();
    mathLoading = false;
    mathFailed = true;
    for (const notice of document.querySelectorAll('[data-math-notice]')) {
      const button = notice.querySelector('button');
      button.textContent = '重试公式排版';
      button.removeAttribute('aria-disabled');
    }
    mathIssue();
  };
  document.head.append(script);
}

const mathExtension = {
  name:'equation', level:'inline',
  start(src) { return src.search(/\$|\\(?:[[(]|[dt]?frac\{)/); },
  tokenizer(src) {
    for (const [kind, re] of delimiters) {
      const match = re.exec(src);
      if (match) return {type:'equation',raw:match[0],text:match[1],kind};
    }
    // A scanned unit can include an undelimited numeric fraction. Never guess at prose, dates or ratios.
    const fraction = /^\\[dt]?frac\{[+-]?\d+\}\{\d+\}/.exec(src);
    if (fraction) return {type:'equation', raw:fraction[0], text:fraction[0], kind:'inline'};
    // Buffer an unfinished TeX tail only during streaming. Keep dollars and code literal.
    if (this.lexer.options.partialAnswer &&
        (/^(?:\\[([]|\$\$)/.test(src) || /^\$(?!\s)[^$\n]*\\[a-zA-Z]/.test(src))) {
      return {type:'equation', raw:src, kind:'pending'};
    }
  },
  renderer(token) {
    if (token.kind === 'pending') return '<span class="math-pending" aria-label="正在接收公式">…</span>';
    if (typeof document !== "undefined") loadMath();
    return '<span class="math-source '+(token.kind === 'block' ? 'block-math' : '')+'" data-tex="'+esc(token.text)+'">'+esc(readableEquation(token.text))+'</span>';
  }
};
// A table or a list is recognized before inline TeX. Shield only structural
// characters in complete formulas. Restore literal pipes/newlines, never HTML.
const protectedParts = new RegExp(
  /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))|(`+)[^\n]*?\2(?!`)|\\[\\$]/.source +
  '|' + equationsInProse.source, 'gm');
function parse(text, options, inline = false) {
  const render = source => inline ? parser.parseInline(source, options) : parser.parse(source, options);
  if (!/[\n|]/.test(text) || !/[$\\]/.test(text)) return render(text);
  let prefix = '\uE000';
  while (text.includes(prefix)) prefix += '\uE001';
  const masked = text.replace(protectedParts, (raw, fence, code) => fence || code ? raw :
    raw.replaceAll('|', prefix + 'p').replaceAll('\n', prefix + 'n'));
  return render(masked).replaceAll(prefix + 'p', '|').replaceAll(prefix + 'n', '\n');
}

const blankExtension = {
  name:'answerBlank', level:'inline',
  start(src) { return src.indexOf('___'); },
  tokenizer(src) {
    const match = /^_{3,}(?:[ \t]*[0-9０-９]{1,4}[ \t]*_{3,})?/.exec(src);
    if (match) return {type:'answerBlank', raw:match[0]};
  },
  renderer({raw}) {
    const active = raw === this.parser.options.highlightBlank;
    const tag = active ? 'mark' : 'span';
    return `<${tag} class="answer-blank">${esc(raw)}</${tag}>`;
  }
};

// Keep each option and its wrapped lines together. Only a sequence starting
// at A qualifies. Two alternatives need distinct lines to exclude initials.
const choiceStart = /[\n？。](?=(?:\*\*)?[AＡ][.．])/;
const choiceExtension = {
  name:'choices', level:'block',
  start(src) {
    const at = choiceStart.exec(src);
    if (at) return at.index + at[0].length;
  },
  tokenizer(src) {
    if (!/^(?:\*\*)?[AＡ][.．]/.test(src) || /^[^\n]*\|[^\n]*\n[ |:-]*---/.test(src)) return;
    let raw = '';
    const rows = [];
    for (const line of src.split('\n', 16)) {
      if (!line.trim()) {
        if (rows.length) raw += '\n';
        continue;
      }
      const prose = line.replace(equationsInProse, part => ' '.repeat(part.length));
      const labels = [...prose.matchAll(/(\*\*)?([A-HＡ-Ｈ])([.．])\1/g)]
        .filter(m => !m.index || /[ \t　；;]/.test(line[m.index-1]));
      if (!labels.length || labels[0].index !== 0 || line.includes('`')) break;
      const next = labels.map((m,i) => ({
        letter:m[2].normalize('NFKC'), label:m[2]+m[3],
        body:line.slice(m.index + m[0].length, labels[i+1]?.index).trim()
      }));
      if (!next.every((row,i) => row.body && row.letter === 'ABCDEFGH'[rows.length+i])) break;
      rows.push(...next);
      raw += line + '\n';
    }
    if (rows.length < 2 || (rows.length === 2 && !/\n(?:\*\*)?[BＢ]/.test(raw))) return;
    return {type:'choices', raw:src.slice(0,raw.length),
      rows:rows.map(r => ({label:r.label, tokens:this.lexer.inlineTokens(r.body)}))};
  },
  renderer({rows}) {
    return '<div class="choice-group" role="list">' + rows.map(({label,tokens}) =>
      '<div class="choice-row" role="listitem"><span>' + esc(label) + '</span> <span>' +
      this.parser.parseInline(tokens) + '</span></div>').join('\n') + '</div>\n';
  }
};

// Marked masks code spans and escaped punctuation before testing emphasis. Use that
// same mask so a literal pair of stars cannot accidentally close a prose label.
const proseEmphasis = {
  del(src) {
    // In schoolwork a single tilde before a number often denotes a range.
    return /^~[0-9０-９]/.test(src) ? {type:'text',raw:'~',text:'~'} : false;
  },
  hr(src) {
    const blank = /^ {0,3}(_{3,})[ \t]*(?:\n|$)/.exec(src);
    return blank ? {type:'paragraph',raw:blank[0],text:blank[1],tokens:this.lexer.inlineTokens(blank[1])} : false;
  },
  emStrong(src, maskedSrc, previous) {
    if (!src.startsWith('**') || src[2] === '*') return false;
    const masked = maskedSrc.slice(-src.length);
    const firstPair = masked.indexOf('**', 2);
    let end = firstPair;
    if (end >= 0 && /[$\\]/.test(src.slice(2, end))) {
      for (const equation of src.matchAll(equationsInProse)) {
        if (equation.index >= end) break;
        // Inline code is already masked by Marked. Our TeX extension also owns its stars.
        if (src[equation.index] === '$' && masked[equation.index] !== '$') continue;
        if (src[equation.index] === '\\' && !masked.startsWith('++', equation.index)) continue;
        const after = equation.index + equation[0].length;
        if (end < after) end = masked.indexOf('**', after);
      }
    }
    let raw, text;
    if (end >= 0) {
      if (masked[end + 2] === '*' || masked.slice(2, end).includes('\n')) return false;
      raw = src.slice(0, end + 2);
      const inner = src.slice(2, end);
      text = inner.trim();
      const tightEnd = /\p{P}$/u.test(text) && /^[\p{L}\p{N}]/u.test(src.slice(raw.length));
      const tightStart = /^\p{P}/u.test(text) && /[\p{L}\p{N}]$/u.test(previous);
      const paddedLabel = inner !== text && /\p{Script=Han}|\p{P}$/u.test(text);
      if (!/\p{L}/u.test(text) || !(tightEnd || tightStart || paddedLabel || end !== firstPair)) return false;
    } else {
      // While the last line is still arriving, its closing delimiter may be in the next chunk.
      const insideWord = /[\p{L}\p{N}]$/u.test(previous) && !/\p{Script=Han}$/u.test(previous);
      const body = src.slice(2);
      if (!this.lexer.options.partialAnswer || insideWord || src.includes('\n')) return false;
      if (/^\s/u.test(body) && !/\p{Script=Han}/u.test(body)) return false;
      raw = src;
      text = body.replace(/\*$/, '').trimStart();
    }
    return {type:'strong', raw, text, tokens:this.lexer.inlineTokens(text)};
  }
};
// Only distinguish labels the author actually wrote. Long, independently
// punctuated lines keep their original breaks with a little extra leading.
function paragraph({tokens}) {
  const lines = [[]];
  for (const token of tokens) {
    if (token.type === 'br') lines.push([]);
    else lines.at(-1).push(token);
  }
  const output = lines.map(line => this.parser.parseInline(line)
    .replace(/^(第[一二三四五六七八九十\d]{1,3}步|思路|解法[一二三\d]?|答案|解析|结论|证明|注意|易错点|提示|作答要求)([：:])/, '<strong>$1$2</strong>'));
  let html = output[0];
  for (let i = 1; i < lines.length; i++) {
    const last = lines[i-1].at(-1);
    const passage = last?.type === 'text' && /[。！？.!?][”’」"]?\s*$/.test(last.text)
      && lines[i-1].reduce((n, token) => n + (token.type === 'text' ? token.text.length : 0), 0) >= 60;
    const step = /^<strong>(?:第[一二三四五六七八九十\d]{1,3}步|解法[一二三\d]?|结论|易错点)[：:]/.test(output[i]);
    html += (passage || step ? '</p>\n<p>' : '<br>') + output[i];
  }
  return '<p>' + html + '</p>\n';
}

const parser = new Marked({gfm:true, breaks:true, extensions:[mathExtension, blankExtension, choiceExtension], tokenizer:proseEmphasis, renderer:{
  paragraph,
  html({text}) { return esc(text); },
  link({tokens}) { return this.parser.parseInline(tokens); },
  image({text}) { return esc(text || '图片'); }
}});
export function renderAnswer(text, partialAnswer = false, {number, graded} = {}) {
  const source = String(text || '');
  const options = {partialAnswer, highlightBlank:targetBlank(source, number)?.[0]};
  // The batch importer stores these two fields together. Never label free-form chat this way.
  const saved = graded && source.indexOf('\n\n') === source.lastIndexOf('\n\n') &&
    /^你的作答：([\s\S]+?)\n\n(?=\S)/.exec(source);
  if (!saved) return parse(source, options);
  return '<div class="written-work"><span class="reading-label">你的作答：</span>' +
    parse(saved[1], options) + '</div><div class="grading-note"><span class="reading-label" data-reading-label>批改反馈</span>' +
    parse(source.slice(saved[0].length), options) + '</div>';
}

export function renderTitleInline(text, number) {
  return parse(text, {highlightBlank:targetBlank(text, number)?.[0]}, true);
}
