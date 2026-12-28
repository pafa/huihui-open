import assert from 'node:assert/strict';
import test from 'node:test';
import {awaitingReport,elapsedClock,elapsedText,homeworkProgress,pauseReason,statusText,historyStatus,updateBatchWatch,replyKey} from '../web/batches.js';
import {openPhotoDraft} from '../web/photo-drafts.js';
import {markerPosition,recheckSummary} from '../web/batches.js';

test('answer labels sit outside small answers and stay on the page near its edges',()=>{
  const outside='calc(100% + 9px)';
  assert.deepEqual(markerPosition([.25,.49,.02,.02]),{left:outside,top:'50%',transform:'translateY(-50%)'});
  assert.deepEqual(markerPosition([.97,.96,.03,.04]),{right:outside,bottom:'0'});
  assert.deepEqual(markerPosition([.02,.01,.92,.05]),{left:'0',top:outside});
  assert.deepEqual(markerPosition([.03,.94,.96,.06]),{right:'0',bottom:outside});
  assert.deepEqual(markerPosition([0,0,1,1]),{left:'4px',top:'4px'});
});

for (const [kind,verb] of [['exam','核对'],['homework','批改']]) {
  test(kind+' uses the reported count before the first result, during work, and during retries', () => {
    const batch={kind,status:'queued',pageCount:12,pagesCompleted:4,
      items:[{status:'wrong'},{status:'uncertain'}],progress:{action:'review',reviewedCount:0}};
    assert.equal(statusText({...batch,pagesCompleted:0}),'已收到 12 页 · 等待'+verb);
    assert.equal(statusText(batch),'已核对 4 / 12 页 · 等待'+verb);
    assert.equal(statusText({...batch,progress:{queuePosition:2}}),'已收到，排队第 2 位');
    assert.equal(statusText({...batch,status:'processing'}),'已核对 4 / 12 页');
    const progress={action:'review',reviewedCount:7};
    assert.equal(statusText({...batch,status:'processing',progress:{action:'review',activeGroups:2,reviewedCount:0}}),
      '已核对 4 / 12 页');
    assert.equal(statusText({...batch,status:'processing',progress}),'已核对 4 / 12 页 · 已'+verb+' 7 个小问');
    assert.equal(statusText({...batch,progress:{...progress,retrying:true}}),'已核对 4 / 12 页 · 已'+verb+' 7 个小问 · 已保留进度，稍后自动继续');
    assert.equal(statusText({...batch,status:'failed',progress}),'处理暂停 · 已核对 4 / 12 页 · 已'+verb+' 7 个小问');
    assert.doesNotMatch(statusText({...batch,progress:null}),/[0-9%/]/);
    assert.doesNotMatch(statusText({...batch,progress:{reviewedCount:-1}}),/[0-9%/]/);
  });
}

test('history directs the student to pending answers before reporting wrong answers',()=>{
  const resumed={kind:'homework',status:'queued',progress:{action:'review',readCount:4,
    retrying:true,reviewedCount:1,verifiedItems:[{status:'wrong'}]}};
  assert.equal(statusText(resumed),'已读到 4 个小问 · 已保留进度，稍后自动继续');
  const b={status:'ready',wrongCount:0,uncertainCount:2};
  assert.equal(historyStatus(b),'2 处待确认');
  assert.equal(historyStatus({...b,wrongCount:1}),'2 处待确认 · 1 道错题');
  assert.equal(historyStatus({status:'ready',items:[{status:'correct'}]}),'已完成');
  assert.equal(historyStatus({status:'ready',items:[{status:'uncertain'}]}),'1 处待确认');
  assert.equal(statusText({kind:'homework',status:'processing',progress:{action:'review',reviewedCount:2,verifiedItems:[
    {status:'wrong',provisional:true},{status:'correct'}]}}),'正在批改作业 · 已批改 1 个小问');
});

test('only active reports are watched, unread reports survive a reload until opened',()=>{
  const exam={kind:'exam',id:'exam',status:'queued'},work={kind:'homework',id:'work',status:'processing'};
  const watch=new Map();
  const initial=updateBatchWatch(watch,[exam,work,{...exam,id:'old',status:'ready'}]);
  assert.deepEqual(initial,{exam:{running:1,unread:0},homework:{running:1,unread:0}});
  const restored=new Map(JSON.parse(JSON.stringify([...watch])));
  const ready={...exam,status:'ready'};
  assert.deepEqual(updateBatchWatch(restored,[ready]).exam,{running:0,unread:1});
  assert.deepEqual(updateBatchWatch(restored,[{...work,status:'ready'}],'work').homework,{running:0,unread:0});
  assert.deepEqual(updateBatchWatch(restored,[ready],'exam').exam,{running:0,unread:0});
  assert.equal(restored.size,0);
});

test('correction attachments are independent across actions, items, batches and login cycles',t=>{
  const data=new Map();
  globalThis.sessionStorage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  t.after(()=>{delete globalThis.sessionStorage;});
  const draft=(id,action='correct',batch='batch-one',cycle='test-cycle')=>openPhotoDraft('tester',cycle,()=>true,
    {key:replyKey(batch,action,id)+'.photo',limit:1});
  draft('A').order([{id:'photo-a'}]);
  draft('B').order([{id:'photo-b'}]);
  draft('A','dismiss').order([]);
  assert.deepEqual(draft('A','correct','batch-two').initial,[]);
  assert.deepEqual(draft('A','correct','batch-one','new-cycle').initial,[]);
  assert.equal(draft('A').initial[0].id,'photo-a');
  draft('A').order([]);
  assert.equal(draft('B').initial[0].id,'photo-b');
});

test('homework shows only the latest verified snapshot; whole-exam feedback stays private', () => {
  const first={page:1,number:'<甲>',status:'wrong',provisional:true,question:'私有题面'};
  const rows=[first,...Array.from({length:8},(_,i)=>({page:2,number:String(i+1),status:'correct'}))];
  const batch={kind:'homework',status:'processing',progress:{action:'review',verifiedItems:rows}};
  const short=homeworkProgress(batch);
  assert.match(short,/初判结果将在整份核对后确认/);
  assert.match(short,/&lt;甲&gt;/);
  assert.doesNotMatch(short,/私有题面|<甲>/);
  assert.equal((short.match(/<li>/g)||[]).length,6);
  assert.equal((homeworkProgress(batch,true).match(/<li>/g)||[]).length,9);
  assert.equal(homeworkProgress({...batch,kind:'exam'}),'');
  assert.equal(homeworkProgress({...batch,status:'ready'}),'');
  assert.equal(homeworkProgress({...batch,progress:{action:'review',verifiedItems:[]}}),'');
});

test('elapsed time uses the supplied timestamps and survives reload, pauses and clock skew', () => {
  const start=1780000000000;
  assert.equal(elapsedText(start,start+65000),'已用时 1 分 5 秒');
  assert.equal(elapsedText(start,start+1500),'已用时 1 秒');
  assert.equal(elapsedText(start,start-500),'已用时 0 秒');
  for (const missing of [undefined,NaN,0,null]) assert.equal(elapsedText(missing,start),'');
});

test('manual resume excludes the pause, automatic retries keep the same round, and final clocks freeze', t=>{
  const startedAt=1780000000000, resumedAt=startedAt+5447000;
  t.mock.method(Date,'now',()=>resumedAt+20000);
  const initial={action:'review',startedAt,stoppedAt:startedAt+951000};
  assert.match(elapsedClock({status:'failed',progress:initial}),/>已用时 15 分 51 秒</);
  const progress={action:'review',startedAt,resumedAt};
  for (const status of ['queued','processing']) {
    const clock=elapsedClock({status,progress:{...progress,retrying:status==='queued'}});
    assert.match(clock,/本轮已用时 20 秒/);
    assert.match(clock,new RegExp('data-batch-clock="'+resumedAt+'" data-batch-resumed'));
  }
  const end=resumedAt+142000;
  for (const html of [
    elapsedClock({status:'failed',progress:{...progress,stoppedAt:end}}),
    elapsedClock({status:'ready',reviewTiming:{startedAt,resumedAt,completedAt:end}})
  ]) {
    assert.match(html,/本轮已用时 2 分 22 秒/);
    assert.doesNotMatch(html,/role="timer"|data-batch-clock/);
  }
  assert.equal(elapsedClock({status:'failed',progress:{...progress,stoppedAt:resumedAt-1}}),'');
  assert.equal(elapsedClock({status:'processing',progress:{...progress,action:'recheck'}}),'');
  assert.match(elapsedClock({status:'failed',progress:{...initial,resumedAt:startedAt}}),/>已用时 15 分 51 秒</);
});

test('paused reports distinguish incomplete verification, service restrictions and older temporary failures',()=>{
  assert.equal(pauseReason('verification'),'核对结果还不完整，已暂停。原图已保留。');
  assert.match(pauseReason('service'),/请联系管理员，服务恢复后再继续/);
  assert.match(pauseReason('material'),/补充清晰页面/);
  for (const issue of ['verification','temporary',undefined]) {
    assert.match(pauseReason(issue),/已暂停/);
    assert.doesNotMatch(pauseReason(issue),/自动继续/);
    assert.equal(historyStatus({status:'failed',issue,progress:{retrying:true}}),'处理暂停');
  }
});

test('a single-question action does not borrow whole-report counts', () => {
  const batch={status:'processing',kind:'exam',pageCount:12,pagesCompleted:12};
  assert.equal(statusText({...batch,progress:{action:'correct',itemNumber:'3',reviewedCount:42}}),'正在核对第 3 题的订正');
  assert.equal(statusText({...batch,progress:{action:'confirm'}}),'正在核对作答');
  const paused={...batch,status:'failed',issue:'access_hold',progress:{action:'confirm',itemNumber:'3'}};
  assert.equal(statusText(paused),'作答已保存，等待服务恢复');assert.equal(awaitingReport(paused),false);
  assert.equal(statusText({...batch,status:'queued',progress:{action:'correct',itemNumber:'3'}}),'第 3 题的订正已收到，等待核对');
  assert.equal(statusText({...batch,progress:{action:'recheck',itemNumber:'3'}}),'正在复核第 3 题');
  assert.match(statusText({...batch,status:'queued',progress:{action:'recheck',itemNumber:'3',retrying:true}}),/自动继续/);
});

test('recheck decisions and independent corrections are distinct in the report',()=>{
  const item={status:'wrong',corrected:true},previous={status:'wrong'};
  assert.equal(recheckSummary(item),'');
  for (const [status,summary] of [['correct','复核后改判为正确'],['wrong','复核后维持原判'],['uncertain','复核还需补充证据，暂保留原判']]) {
    assert.equal(recheckSummary({...item,rechecks:[{previous,status}]}),summary);
  }
});

test('review drafts stay private through retries and final failures, single-question work keeps the published report', () => {
  for (const kind of ['exam','homework']) {
    const batch={kind,items:[{status:'wrong'}]};
    for (const status of ['queued','processing','failed']) {
      assert.ok(awaitingReport({...batch,status,progress:{action:'review',reviewedCount:4}}));
      assert.ok(awaitingReport({...batch,status,progress:null}));
      assert.equal(awaitingReport({...batch,status,progress:{action:'correct'}}),false);
      assert.equal(awaitingReport({...batch,status,progress:{action:'confirm'}}),false);
      assert.equal(awaitingReport({...batch,status,progress:{action:'recheck'}}),false);
    }
    assert.equal(awaitingReport({...batch,status:'ready',progress:null}),false);
  }
});

test('live timers are quiet, finished durations use persisted boundaries, and missing boundaries stay blank', () => {
  const start=1780000000000;
  const live=elapsedClock({status:'processing',progress:{action:'review',startedAt:start}});
  assert.match(live,/role="timer" aria-live="off"/);
  assert.match(live,new RegExp('data-batch-clock="'+start+'"'));
  const timing={startedAt:start,completedAt:start+84000};
  for(const html of [
    elapsedClock({status:'ready',reviewTiming:timing}),
    elapsedClock({status:'failed',progress:{startedAt:start,stoppedAt:timing.completedAt}})
  ]) {
    assert.match(html,/1 分 24 秒/);
    assert.doesNotMatch(html,/role="timer"|data-batch-clock/);
  }
  assert.equal(elapsedClock({status:'ready',reviewTiming:{startedAt:start}}),'');
  assert.equal(elapsedClock({status:'failed',progress:{startedAt:start},reviewTiming:timing}),'');
  assert.equal(elapsedClock({status:'failed',progress:{startedAt:start}}),'');
  assert.equal(elapsedClock({status:'processing',progress:{action:'confirm'},reviewTiming:timing}),'');
});

test('only the displayed badge for a checked verdict can acknowledge homework delivery',()=>{
  const html=homeworkProgress({kind:'homework',status:'processing',progress:{action:'review',verifiedItems:[
    {page:1,number:'1',status:'wrong',provisional:true},{page:1,number:'2',status:'suggestion'},
    {page:1,number:'3',status:'uncertain'},{page:1,number:'4',status:'correct'}]}});
  assert.equal((html.match(/ data-review-result/g)||[]).length,1);
  assert.match(html,/data-review-result data-status="correct"/);
});

test('the first confirmed homework decision stays visible when six earlier provisional rows precede it',()=>{
  const rows=Array.from({length:6},(_,i)=>({page:1,number:String(i+1),status:'wrong',provisional:true}));
  rows.push({page:3,number:'7',status:'correct'});
  const report={kind:'homework',status:'processing',progress:{action:'review',verifiedItems:rows}};
  assert.match(homeworkProgress(report),/第 7 题.*data-review-result/);
  assert.equal((homeworkProgress(report).match(/<li>/g)||[]).length,6);
  assert.equal((homeworkProgress(report,true).match(/<li>/g)||[]).length,7);
});
