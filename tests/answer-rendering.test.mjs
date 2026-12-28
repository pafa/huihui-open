import assert from 'node:assert/strict';
import test from 'node:test';
import { renderAnswer, renderTitleInline } from '../web/render.js';

test('Chinese labels remain bold against surrounding text and tolerate padding inside the markers', () => {
  for (const label of ['**作答要求：**', '**作答要求： **', '** 作答要求： **']) {
    assert.equal(renderAnswer(label + '选出一项。').trim(), '<p><strong>作答要求：</strong>选出一项。</p>');
  }
  assert.equal(renderAnswer('请**“判断”**真伪，**再说明：**为什么。').trim(),
    '<p>请<strong>“判断”</strong>真伪，<strong>再说明：</strong>为什么。</p>');
  assert.equal(renderAnswer('**A.** Choose **one**.').trim(), '<p><strong>A.</strong> Choose <strong>one</strong>.</p>');
});

test('code, escaped stars and standard nested emphasis keep their Markdown meaning', () => {
  assert.equal(renderAnswer('**`x ** 2` 的含义：**解释').trim(), '<p><strong><code>x ** 2</code> 的含义：</strong>解释</p>');
  assert.equal(renderAnswer('\\*\\*示例\\*\\*，3 * 4，2**3').trim(), '<p>**示例**，3 * 4，2**3</p>');
  assert.match(renderAnswer('```text\n**作答要求：**选出\n```'), /<code[^>]*>\*\*作答要求：\*\*选出/);
  assert.equal(renderAnswer('***重点*** 和 **先 *读题* 再答**').trim(),
    '<p><em><strong>重点</strong></em> 和 <strong>先 <em>读题</em> 再答</strong></p>');
  assert.match(renderAnswer('**<i>示例</i>：**读'), /<strong>&lt;i&gt;示例&lt;\/i&gt;：<\/strong>读/);
});

test('a preview can receive the two closing stars in separate chunks', () => {
  for (const tail of ['作答要求：', '作答要求：*', '作答要求：**']) {
    assert.equal(renderAnswer('**' + tail, true).trim(), '<p><strong>作答要求：</strong></p>');
  }
  assert.equal(renderAnswer('前文**作答', true).trim(), '<p>前文<strong>作答</strong></p>');
  assert.equal(renderAnswer('2 ** 3 + 4 ** 5', true).trim(), '<p>2 ** 3 + 4 ** 5</p>');
  for (const equation of ['$n**2$', '\\(n**2\\)']) {
    const rendered = renderAnswer('**' + equation + '：**选出', true);
    assert.match(rendered, /<strong><span .*data-tex="n\*\*2">.*<\/span>：<\/strong>选出/);
  }
});

test('an unavailable formatter keeps the grade readable and literal code safe', async () => {
  const {fallbackAnswer} = await import('../web/study.js');
  const grade = fallbackAnswer('**结论：** 每人两支，因为 \\(6 \\div 3 = 2\\)。');
  assert.match(grade, /<strong>结论：<\/strong> 每人两支，因为 6 ÷ 3 = 2。/);
  assert.match(fallbackAnswer('用 `2 ** 3` 与 <img> 举例'), /<code>2 \*\* 3<\/code> 与 &lt;img&gt;/);
  assert.match(fallbackAnswer('2 ** 3 + 4 ** 5'), /2 \*\* 3 \+ 4 \*\* 5/);
  assert.match(fallbackAnswer('面积是 \\(\\frac{a}{b}\\)。'), />面积是 公式。<\/p>/);
});

test('line breaks and complete equations survive in previews, tables and final answers', () => {
  const stem = '条件一。\n条件二。\n\\(\\frac{1}{2}\\)\n（1）求和。\n（2）说明理由。';
  for (const preview of [true, false]) {
    const html = renderAnswer(stem, preview);
    assert.equal(html.match(/<br\s*\/?>/g)?.length, 4);
    assert.ok(html.includes('data-tex="\\frac{1}{2}"'));
    assert.doesNotMatch(html, /math-pending/);
    assert.match(renderAnswer('| 条件 | 值 |\n|---|---|\n| 甲 | $x$ |', preview), /<td><span .*data-tex="x"/);
  }
});

test('only a streaming math tail is buffered, leaving code, currency and completed formulas alone', () => {
  for (const tail of ['\\(\\frac{1}', '\\[x^2+', '$$\\sqrt{', '$\\frac{1}{2}']) {
    const html = renderAnswer('第一步 $a$。\n' + tail, true);
    assert.match(html, /data-tex="a"/);
    assert.match(html, /math-pending/);
    assert.doesNotMatch(html, /\\frac|\\sqrt/);
    assert.doesNotMatch(renderAnswer(tail), /math-pending/);
  }
  assert.match(renderAnswer('费用为 $10', true), /\$10/);
  assert.match(renderAnswer('`\\(\\frac`', true), /<code>\\\(\\frac<\/code>/);
});

test('numbered cloze blanks remain visible, and only an unambiguous source number is highlighted', () => {
  const stem = 'We ____21____ a kite. They ___２２___ a boat.';
  for (const html of [renderAnswer(stem, false, {number:'22'}), renderTitleInline(stem,'22')]) {
    assert.match(html, /<span class="answer-blank">____21____<\/span>/);
    assert.match(html, /<mark class="answer-blank">___２２___<\/mark>/);
    assert.doesNotMatch(html, /<(?:em|strong|hr)\b/);
  }
  assert.doesNotMatch(renderAnswer(stem + ' ___22___', false, {number:'22'}), /<mark/);
  assert.doesNotMatch(renderAnswer(stem, false, {number:'21（2）'}), /<mark/);
  assert.match(renderAnswer('____\n\n__加粗__\n\n---'), /answer-blank[\s\S]*<strong>加粗<\/strong>[\s\S]*<hr>/);
  assert.equal(renderAnswer('3~5 米和 6~8 米，~~旧值~~').trim(), '<p>3~5 米和 6~8 米，<del>旧值</del></p>');
  assert.match(renderAnswer('`___22___`'), /<code>___22___<\/code>/);
});

test('printed options align in order without losing notation, separators or following lines', () => {
  for (const stem of [
    '哪一项正确？A. 甲；B. 乙；C. 丙；D. 丁。',
    '题干\nA．{x|x≤1}　　B．{x|x>1}\nC．空集　　D．全集',
    '题干\n\nＡ．甲\n\nＢ．乙\n\nＣ．丙\n\nＤ．丁',
    '题干\nA. $x$ B. $y$ C. $z$ D. $w$'
  ]) {
    const html = renderAnswer(stem + '\n请说明理由。');
    assert.equal(html.match(/class="choice-row"/g)?.length, 4);
    assert.match(html, /<\/div>\s*<p>请说明理由。<\/p>/);
  }
  assert.match(renderAnswer('选哪项？A. 甲；B. 乙；C. 丙。'), /甲；<\/span>/);
  assert.match(renderAnswer('**A.** Yes\n**B.** No'), /choice-group/);
  assert.match(renderAnswer('A. $\\text{a B. b C. c}$  B. 2  C. 3'), /data-tex="\\text\{a B\. b C\. c\}"/);
  for (const text of ['A. Smith met B. Brown.', 'A、B、C 为三点。', 'A. 甲\nC. 丙', '`A. x B. y C. z`',
    '```\nA. x B. y C. z\n```', '$$\nA. x B. y C. z\n$$']) {
    assert.doesNotMatch(renderAnswer(text), /choice-row/);
  }
});

test('a single table cell can contain absolute values, and multiline TeX cannot turn into a list', () => {
  const table = '| 条件 | 结果 |\n|---|---|\n| $|x|$ | \\(\\frac{1}{2}\\) |';
  for (const partial of [false, true]) {
    const html = renderAnswer(table, partial);
    assert.equal(html.match(/<td>/g).length, 2);
    assert.match(html, /data-tex="\|x\|"/);
    assert.match(html, /data-tex="\\frac\{1\}\{2\}"/);
    const aligned = renderAnswer('$$\n-x=y\n+ z\n$$', partial);
    assert.match(aligned, /data-tex="\n-x=y\n\+ z\n"/);
    assert.doesNotMatch(aligned, /<(?:ul|li|hr)>/);
  }
  assert.match(renderAnswer('速度为 −\\frac{3}{5} m/s。'), /−<span [^>]*data-tex="\\frac\{3\}\{5\}"/);
  assert.doesNotMatch(renderAnswer('`\\frac{3}{5}`，12/5'), /data-tex/);
  assert.match(renderAnswer('预算 $10，变量 $y$。'), /预算 \$10，变量 <span [^>]*data-tex="y"/);
  assert.match(renderAnswer('```\n$x|y$\n___\n```'), /<code>\$x\|y\$\n___/);
});

test('breaks follow explicit steps and original paragraphs without rewriting feedback or escaping', () => {
  const text = '第一步：代入。\n$$x=2$$\n第二步：检查。';
  const html = renderAnswer(text);
  assert.match(html, /<\/span><\/p>\s*<p><strong>第二步：<\/strong>检查。<\/p>/);
  const long = '一段完整的阅读材料'.repeat(9) + '。';
  assert.equal(renderAnswer(long + '\n下一段。').trim(), '<p>' + long + '</p>\n<p>下一段。</p>');
  assert.equal(renderAnswer(long + '没有换行。').trim(), '<p>' + long + '没有换行。</p>');
  const graded = '你的作答：<b>3</b>\n\n**检查单位。**';
  assert.doesNotMatch(renderAnswer(graded), /written-work/);
  const feedback = renderAnswer(graded, false, {graded:true});
  assert.match(feedback, /written-work[\s\S]*&lt;b&gt;3&lt;\/b&gt;[\s\S]*grading-note[\s\S]*<strong>检查单位。<\/strong>/);
  assert.doesNotMatch(feedback, /<b>/);
  assert.doesNotMatch(renderAnswer('你的作答：第一段\n\n第二段\n\n反馈', false, {graded:true}), /grading-note/);
});
