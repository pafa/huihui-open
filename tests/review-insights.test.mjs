import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionDay, inPeriod, periodStart, tagValues, missingTag, matchesTags, matchesMastery,
  masteryCounts, tagRanking, weeklyActivity, reviewQueue, reviewScope, reviewRound } from '../web/review-insights.js';

const date = (year,month,day,hour = 0) => new Date(year,month-1,day,hour);
const item = (id,created,classification,known = false,events = []) => ({id,created:+created,classification,known,events});

test('collection dates show the local month and day and retain the year in the machine date', () => {
  assert.deepEqual(collectionDay(+date(2026, 1, 1)), {iso:'2026-01-01', label:'1月1日'});
  assert.deepEqual(collectionDay(+date(2025, 12, 31, 23)), {iso:'2025-12-31', label:'12月31日'});
  assert.deepEqual(collectionDay(+date(2024, 2, 29)), {iso:'2024-02-29', label:'2月29日'});
  for (const missing of [undefined, null, 0, NaN, 1e16]) assert.equal(collectionDay(missing), null);
});

test('rolling periods use local dates, clamp short months and end at the current instant', () => {
  const now = date(2024,3,31,14);
  assert.equal(+periodStart('month',now),+date(2024,2,29));
  assert.equal(+periodStart('half',date(2025,8,31)),+date(2025,2,28));
  assert.equal(+periodStart('year',date(2024,2,29)),+date(2023,2,28));
  const start = +date(2024,2,29);
  const records = [start-1,start,+now,+now+1].map((time,i) => item(i,time));
  assert.deepEqual(inPeriod(records,'month',now).map(r => r.id),[1,2]);
  assert.deepEqual(inPeriod(records,'all',now),records);
});

test('each question contributes once per label and unclassified records stay selectable', () => {
  const a = item('a',1,{subject:'数学',topics:['几何',' 几何 ','面积','']});
  const b = item('b',2,{subject:'数学',topics:['几何']},true);
  const c = item('c',3,{subject:'语文',topics:['不确定']});
  const d = item('d',4,null);
  assert.deepEqual(tagValues(a.classification,'topics'),['几何','面积']);
  assert.deepEqual(tagRanking([a,b,c,d],'topics'),{rows:[['几何',2],['面积',1]],missing:2});
  const selected = new Map([['subject','数学'],['topics','面积']]);
  assert.deepEqual([a,b,c,d].filter(r => matchesTags(r,selected)),[a]);
  assert.deepEqual([a,b,c,d].filter(r => matchesTags(r,selected,'topics')),[a,b]);
  assert.deepEqual([a,b,c,d].filter(r => matchesTags(r,new Map([['topics',missingTag]]))),[c,d]);
  assert.deepEqual(masteryCounts([]),{all:0,familiar:0,learning:0});
  assert.deepEqual(masteryCounts([a,b,c,d]),{all:4,familiar:1,learning:3});
  assert.deepEqual([a,b,c,d].filter(r => matchesMastery(r,'familiar')),[b]);
});

test('weekly activity counts actual attempts even on older questions and rejects future events', () => {
  const now = date(2026,11,27,14);
  const old = item('old',date(2025,1,1),null,false,[
    {mode:'grade',message:'答题',created:+date(2026,11,25)},
    {mode:'grade',message:'看答案',reveal:true,created:+now},
    {mode:'grade',message:'未来事件',created:+now+1}
  ]);
  const sunday = item('sun',date(2026,11,22));
  const monday = item('mon',date(2026,11,23));
  const future = item('future',+now+1);
  const stats = weeklyActivity([old,sunday,monday,future],now);
  assert.deepEqual([stats.questions,stats.practice],[1,1]);
  assert.deepEqual(stats.days.map(d=>d.questions),[0,1,1,0,0,0,0]);
  assert.deepEqual(stats.days.map(d=>d.practice),[0,0,0,0,1,0,0]);
});

test('an assessed ambiguous stage remains selectable separately from questions awaiting classification', () => {
  const list = [item('ambiguous', 1, {stage:'不确定'}), item('confirmed', 2, {stage:'高中'}), item('pending', 3, null)];
  assert.deepEqual(tagRanking(list, 'stage').missing, 1);
  for (const [label, id] of [['学段待定','ambiguous'], ['高中','confirmed'], [missingTag,'pending']]) {
    assert.deepEqual(list.filter(r => matchesTags(r, new Map([['stage',label]]))).map(r => r.id), [id]);
  }
});

test('group review includes every unfamiliar original, with saved explanations and untried items first', () => {
  const solved = {mode:'solve',reply:{answer:'解答'}};
  const a = item('old-tried',100,{subject:'数学'},false,[solved,{mode:'grade',message:'答案'}]);
  const b = item('fresh',200,{subject:'数学'},false,[solved]);
  const c = item('known',90,{subject:'数学'},true,[solved]);
  const d = item('pending',70,{subject:'数学'});
  const e = item('other',10,{subject:'语文'},false,[solved]);
  const match = [a,b,c,d,e].filter(r => matchesTags(r,new Map([['subject','数学']])));
  assert.deepEqual(reviewQueue(match).map(x=>x.id),['fresh','old-tried','pending']);
  for (const total of [8,16,150]) {
    const additional = Array.from({length:total-3}, (_, i) => item('q'+i, 400+i, null, false, [solved]));
    assert.deepEqual(reviewQueue([...match,...additional]).map(x=>x.id), ['fresh', ...additional.map(q=>q.id), 'old-tried', 'pending']);
  }
  assert.deepEqual(reviewQueue([c]), []);
});

test('a filtered summary, its topic links and the full book review count use explicit populations', () => {
  const records = Array.from({length:24}, (_,i) =>
    item(i, 100+i, {subject:i<11 ? '数学' : '语文', topics:i%2 ? ['几何'] : ['分数','分数']},
      i>=8 && i<11 || i>=19));
  const tags = new Map([['subject','数学']]);
  const math = reviewScope(records,tags,'learning','recent');
  assert.equal(reviewRound(records).length,16);
  assert.deepEqual(math.counts,{all:11,learning:8,familiar:3});
  assert.deepEqual(math.visible.map(r=>r.id),[7,6,5,4,3,2,1,0]);
  const weak = tagRanking(math.tagged.filter(r => !r.known),'topics');
  for (const [topic,count] of weak.rows) {
    tags.set('topics',topic);
    const questions = reviewScope(records,tags,'learning','oldest');
    assert.equal(questions.visible.length,count);
    assert.ok(questions.visible.every(r=>!r.known && r.classification.topics.includes(topic)));
  }
  assert.equal(reviewScope(records,new Map(),'all','oldest').visible.length,24);
  assert.equal(records[0].id,0);
});

test('review preserves the current order for undo, removes deleted items and starts fresh next round', () => {
  for (const count of [0,1,8,16,100]) {
    const rows = Array.from({length:count}, (_,i) => item('id'+i,100+i));
    const first = reviewRound(rows);
    assert.equal(first.length,count);
    const order = first.map(item=>item.id);
    if (!count) { assert.deepEqual(reviewRound(rows,order),[]); continue; }
    const index = Math.min(11,count-1);
    const updated = rows.map((item,i)=>({...item,known:i===index})).reverse();
    const active = reviewRound(updated,order);
    assert.deepEqual(active.map(item=>item.id),order);
    assert.equal(active[index].known,true);
    assert.equal(reviewRound(updated).length,count-1);
    active[index].known = false;
    assert.deepEqual(reviewRound(updated,order).map(item=>item.id),order);
    const remaining = updated.filter(item=>item.id!==order[index]);
    assert.deepEqual(reviewRound(remaining,order).map(item=>item.id),order.filter(id=>id!==order[index]));
  }
});

test('six imported mistakes, review views and handwritten submissions are distinct activities', () => {
  const now = date(2026,12,12,14);
  const homework = Array.from({length:6}, (_,i) => ({...item(i,now),batchSource:{kind:'homework'}}));
  const {questions,homework:added} = weeklyActivity(homework,now);
  assert.deepEqual([questions,added],[0,6]);
  const exam = {...item(10,now),batchSource:{kind:'exam'},events:[
    {mode:'grade',reveal:true,reply:{},created:+now},
    {mode:'grade',imageIds:['photo'],created:+now}
  ]};
  const stats = weeklyActivity([...homework, exam, {...exam,batchSource:{kind:'exam',excluded:true}}], now);
  assert.deepEqual([stats.exam,stats.questions,stats.views,stats.practice],[1,0,1,1]);
});

test('only the first unassisted assessed submission counts, including photos, excluding old feedback', async () => {
  const {learningSummary} = await import('../web/review-insights.js');
  const grade = (practiceId,verdict,rest={}) => ({mode:'grade',practiceId,message:'作答',reply:{verdict},...rest});
  const original = {...item(1,100,null,false,[
    grade('a','wrong'),grade('a','wrong'),grade('a','correct'),
    grade('b','correct',{message:'',imageIds:['photo']}),
    grade('c',null,{reveal:true}),grade('c','correct'),
    {mode:'followup',relatedPractice:'d',reply:{}},grade('d','correct'),
    grade('e',undefined),grade('e','correct'),grade('f','partial'),
    grade('g','correct',{assisted:true}),grade('h','uncertain')
  ]), batchSource:{corrected:true}};
  const stats = learningSummary([original,item(2,200)],new Date(400));
  assert.deepEqual([stats.right,stats.graded,stats.unknown,stats.hinted,stats.read],[1,3,2,2,1]);
  for (const key of ['independent','corrected','repeated']) assert.deepEqual([...stats.groups[key]],[1]);
  assert.equal(stats.groups.added.size,2);
  assert.equal(stats.groups.due.size,0);
  assert.equal(learningSummary([original],new Date(1e9)).groups.due.size,1);
});
