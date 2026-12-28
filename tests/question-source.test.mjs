import assert from 'node:assert/strict';
import test from 'node:test';
import {sourceChoices, sourceName, sourcePages, transcriptionLabel} from '../web/question-source.js';

import {notebookParts, notebookTitleText, questionTitle, readingExcerpt} from '../web/question-title.js';
import {renderTitleInline} from '../web/render.js';

test('a notebook title uses the original question across batch, scan and typed sources',()=>{
  const title='求图中阴影部分的面积。';
  const source={kind:'exam',title:'合成试卷',number:'4',page:2};
  assert.equal(notebookTitleText({batchSource:source,question:'4. ★★★ '+title,recognizedQuestion:'旧识别'}),title);
  assert.equal(notebookTitleText({recognizedQuestion:'【图1】\n高一数学试卷\n13. '+title,question:'见图片'}),title);
  assert.equal(notebookTitleText({question:'3.14 与 3.140 相等吗？'}),'3.14 与 3.140 相等吗？');
  assert.equal(notebookTitleText({batchSource:source,question:''}),'查看题干原图');
  assert.equal(questionTitle('1. **判断**：A 或 B？', renderTitleInline),'1. <strong>判断</strong>：A 或 B？');
});

test('sibling labels come from the source number and never from the sort position', () => {
  const stem = '将图中的图形分割成指定个数的正方形。';
  const sibling = (id, number, question = stem, batch = 'paper') =>
    ({id, question, batchSource:{id:batch, number}});
  const second = sibling('a', '三、5（２）'), third = sibling('b', '三、5(3)');
  const other = sibling('c', '三、5(1)', stem, 'another-paper');
  const parts = notebookParts([third, other, second]);
  assert.deepEqual([...parts], [['b', {label:'第 3 小问'}], ['a', {label:'第 2 小问'}]]);
  const first = sibling('a', '5（1）', stem + '求周长。');
  const next = sibling('b', '5（2）', stem + '求面积。');
  assert.deepEqual([...notebookParts([first, next])], [['a', {title:'求周长。'}], ['b', {title:'求面积。'}]]);
  assert.equal(notebookTitleText(first), stem + '求周长。');
  assert.equal(notebookParts([sibling('a','5（1）','化简分数。'), sibling('b','5（2）','比较大小。')]).size, 0);
  assert.equal(notebookParts([{id:'x',question:stem}, other]).size, 0);
});

const paper={pages:['cover','stem','figure','answer'].map(pictureId=>({pictureId})),
  items:[{id:'item',page:2,sourcePages:[2,3],inkPage:4,studentAnswer:'17',confirmationPictureId:'confirmation'}]};
const item={batchSource:{itemId:'item',page:2,sourcePages:[2,3],pictureId:'stem'},imageIds:['answer','stem','confirmation']};

test('original pages and answer evidence have independent locations',()=>{
  const choices=sourceChoices(item,paper);
  assert.deepEqual(choices.map(choice=>choice.id),['stem','figure','cover','answer','confirmation']);
  assert.deepEqual(choices.map(choice=>choice.label),['题面 · 第 2 页','题面 · 第 3 页','原卷 · 第 1 页','作答 · 第 4 页','补充的作答图']);
  assert.deepEqual(sourcePages({page:3,sourcePages:[1,3,4,-1,8,2.2]},4),[3,1,4]);
});

test('a verified source ID survives unavailable batch metadata',()=>{
  const choices=sourceChoices(item,null);
  assert.equal(choices[0].id,'stem');
  assert.match(choices[0].label,/题干原图/);
  assert.equal(choices[1].label,'随题保存的图片 1');
});

test('historical records resolve the parent page before unrelated stored pictures',()=>{
  const old={batchSource:{itemId:'item',page:2},imageIds:['answer']};
  const oldPaper={...paper,items:[{id:'item',page:2,inkPage:4}]};
  assert.equal(sourceChoices(old,oldPaper)[0].id,'stem');
  assert.equal(sourceChoices(old,null)[0].label,'随题保存的图片 1');
  assert.equal(transcriptionLabel(old.batchSource),'历史识别文字（可能为摘要）');
  assert.equal(transcriptionLabel(item.batchSource),'题面转录');
  assert.equal(transcriptionLabel({...item.batchSource,transcriptionStatus:'image_only'}),'识别说明');
  assert.equal(sourceName({title:'数学月考',number:'3'}),'数学月考 · 第 3 题');
});

test('a blank worksheet does not acquire an answer label from a default inkPage',()=>{
  const blank={...paper,items:[{id:'item',page:2,inkPage:2,sourcePages:[2],studentAnswer:'',box:[]}]};
  assert.equal(sourceChoices(item,blank)[0].label,'题面 · 第 2 页');
});

test('old scored photos retain line structure and unbroken fractions in the notebook', () => {
  const image = '【图1】\n数学测试卷\n7.（本小题 4 分）选择下列正确的结果。\nA. \\(\\frac{1}{9}\\)\nB. 2\nC. 3';
  const title = questionTitle(notebookTitleText({recognizedQuestion:image}), renderTitleInline);
  assert.doesNotMatch(title, /本小题|测试卷|图1|C\. 3/);
  assert.equal(title.match(/<br\s*\/?>/g)?.length, 2);
  assert.ok(title.includes('data-tex="\\frac{1}{9}"'));
  assert.ok(title.endsWith('B. 2…'));
});

test('a shared passage previews the sentence containing this blank with the source untouched', () => {
  const raw = '第二节（共 2 小题；每小题 2 分，满分 4 分）\nThe sun ___5___ down. We ___6___ home.';
  assert.equal(readingExcerpt(raw,'6'),'We ___6___ home.');
  assert.equal(readingExcerpt(raw,'5'),'The sun ___5___ down.');
  assert.doesNotMatch(readingExcerpt(raw,'7'), /满分/);
  assert.equal(readingExcerpt('选出正确的一项。\nA. 甲  B. 乙  C. 丙'),'选出正确的一项。');
  assert.equal(readingExcerpt('小明拿到 10 分，还差几分？'),'小明拿到 10 分，还差几分？');
  assert.equal(readingExcerpt('先用 $x$。再写 ___3___。','3'),'先用 $x$。再写 ___3___。');
});
