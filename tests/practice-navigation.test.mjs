import assert from 'node:assert/strict';
import test from 'node:test';
import { canPreparePractice, nextPracticeId, practiceFeedback, practiceLabel, practiceOf, tutorRequest } from '../web/study.js';

test('confirmed questions may prepare exercises as soon as their text or picture is saved', () => {
  const record = {notebookKind:'question',question:'',events:[{id:'s',mode:'solve'}]};
  assert.ok(canPreparePractice({...record,question:'长方形的面积是多少？'}));
  assert.ok(canPreparePractice({...record,imageIds:['photo']}));
  assert.ok(canPreparePractice({...record,imageId:'legacy'}));
  assert.equal(canPreparePractice(record), false);
  for (const notebookKind of ['chat','pending']) {
    assert.equal(canPreparePractice({...record,question:'问个问题',notebookKind}),false);
  }
});

test('numbered exercise links remain readable beyond ten, a hundred and a thousand', () => {
  for (const [number, label] of [[1,'一'],[2,'二'],[10,'十'],[11,'十一'],[20,'二十'],
    [105,'一百零五'],[110,'一百一十'],[1010,'一千零一十'],[10001,'一万零一']]) {
    assert.equal(practiceLabel(number), '同类题' + label);
  }
});

test('the same exercise has one task across tabs, retries and reloads', async () => {
  const first = await nextPracticeId('record-a');
  assert.equal(await nextPracticeId('record-a'), first);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const next = await nextPracticeId('record-a', first);
  const reveal = await nextPracticeId(first, 'reveal');
  assert.equal(await nextPracticeId(first, 'reveal'), reveal);
  assert.equal(new Set([first,next,reveal,await nextPracticeId('record-b')]).size, 4);
});

test('original, exercise and grading turns belong to their own page', () => {
  const turns = [
    {id:'s',mode:'solve'}, {id:'a',mode:'practice'},
    {id:'q',mode:'followup'}, {id:'b',mode:'practice'},
    {id:'grade',mode:'grade',practiceId:'a'}, {id:'hint',mode:'followup',relatedPractice:'b'},
    {id:'reference',mode:'grade',practiceId:'a',reveal:true}
  ];
  const shown = id => turns.filter(turn => practiceOf(turn) === id).map(turn => turn.id);
  assert.deepEqual(shown(null), ['s','q']);
  assert.deepEqual(shown('a'), ['a','grade','reference']);
  assert.deepEqual(shown('b'), ['b','hint']);
});

test('exercise requests reference stored material once, including long original questions', () => {
  const record = {id:'record',question:'很长的原题'.repeat(1400),imageIds:['image-a','image-b'],events:[]};
  const actions = [
    {id:'a',mode:'practice'},
    {id:'g',mode:'grade',practiceId:'a',message:'学生的解法'},
    {id:'r',mode:'grade',practiceId:'a',reveal:true,message:'看解答'},
    {id:'f',mode:'followup',relatedPractice:'a',message:'提示'}
  ];
  for (const action of actions) {
    assert.deepEqual(tutorRequest(record, action), {mode:action.mode, recordId:'record',eventId:action.id});
  }
  const original = {id:'s',mode:'solve',reply:{answer:'原题解答',steps:[],tip:''}};
  const follow = {id:'q',mode:'followup',message:'为什么？'};
  const body = tutorRequest({...record,events:[original,follow]}, follow);
  assert.equal(body.question, record.question);
  assert.equal(body.message, follow.message);
  assert.deepEqual(body.history,[{role:'assistant',text:'原题解答'}]);
});

test('only an independent correct answer offers a mastery choice, and previous unclassified feedback stays neutral', () => {
  for (const verdict of ['wrong','partial','uncertain']) {
    const result = practiceFeedback({reply:{verdict}});
    assert.equal(result.retry, verdict === 'uncertain' ? '补充作答' : '再试一次');
    assert.ok(!result.mastery);
  }
  const reply = {verdict:'correct'};
  assert.ok(practiceFeedback({reply, assisted:false}).mastery);
  for (const event of [{reply}, {reply, assisted:true}, {reply, reveal:true}, {reply:{}}, {}, {reply:{verdict:'other'}}]) {
    assert.ok(!practiceFeedback(event).mastery);
  }
});
