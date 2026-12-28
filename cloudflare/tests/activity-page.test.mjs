import test from 'node:test';
import assert from 'node:assert/strict';
import {activityPage} from '../src/activity-page.js';

const url = q=>new URL('/ops/activity'+q,'https://ct.example');
const item = {at:Date.UTC(2026,11,8,6,10),ref:'event/a',accountName:'student & class',accountRef:'s',action:'solve',
  status:'success',subject:'数学',topics:['分数'],operation:{manualRetry:1,answerVisible:0}};

test('list exposes activity metadata and stages with preserved filter links but never the question', async()=>{
  const listing={items:[{...item,question:'隐私原题',answer:'隐私答案'}, {...item,ref:'b',status:'pending',operation:{firstOutputAt:1}}],nextCursor:'ignored&ref=fake'};
  const response=activityPage({listing,accounts:[item],delivery:{configured:true,pending:2,retrying:1,failed:0,lastError:'redirect_rejected'},
    audit:{items:[{action:'detail',actor:'admin-fixture',ref:item.ref,at:item.at}]}},url('?day=2026-12-08&status=success&cursor=cursor1'));
  const html=await response.text();
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/no-store/);
  assert.match(response.headers.get('content-security-policy'),/script-src 'none'/);
  assert.match(response.headers.get('x-robots-tag'),/noindex/);
  assert.match(html,/href="\/ops\/activity\?day=2026-12-08&amp;status=success&amp;cursor=cursor1&amp;ref=event%2Fa"/);
  assert.match(html,/cursor=ignored%26ref%3Dfake/);
  assert.match(html,/student &amp; class/);
  assert.match(html,/显示情况未知/);
  assert.match(html,/已开始输出/);
  assert.match(html,/学生手动重试/);
  assert.match(html,/最近送达/);
  assert.match(html,/已停止转发/);
  assert.match(html,/访问审计/);
  assert.doesNotMatch(html,/隐私原题|隐私答案|<script/i);
});
test('detail escapes untrusted student content, preserves line breaks and offers auditable same-origin image links',async()=>{
  const raw='<img src=x onerror=alert(1)>';
  const detail={...item,question:raw+'\n原题第二行',history:[{action:'followup',message:'我的问题',answer:raw}],
    pictures:[{id:'image/1?next=https://outside.invalid'}],operation:{acceptedAt:item.at,completedAt:item.at+2900,answerVisible:1,manualRetry:0,retries:0}};
  const html=await activityPage({detail},url('?ref=event%2Fa&status=success')).text();
  assert.doesNotMatch(html,/<img\b|<script\b|href="https:\/\/outside/);
  assert.match(html,/&lt;img src=x onerror=alert\(1\)&gt;\n原题第二行/);
  assert.match(html,/已显示回答/);
  assert.match(html,/3 秒/);
  assert.match(html,/我的问题/);
  assert.match(html,/href="\/ops\/activity\/image\?ref=event%2Fa&amp;id=image%2F1%3Fnext%3Dhttps%3A%2F%2Foutside.invalid"/);
  assert.match(html,/href="\/ops\/activity\?status=success"/);
});
test('empty, missing and deleted sources provide distinct read-only states',async()=>{
  assert.match(await activityPage({listing:{items:[]}},url('?action=review')).text(),/当前筛选下没有活动/);
  assert.equal(activityPage({detail:null},url('?ref=gone')).status,404);
  const gone=await activityPage({detail:{...item,action:'batch_homework',available:false}},url('?ref=a')).text();
  assert.match(gone,/原始内容已不可用/);
  const batch=await activityPage({detail:{...item,action:'batch_exam',batch:{kind:'exam',pages:3,items:[{number:'第 2 题',question:'原题',answer:'反馈'}]}}},url('?ref=a')).text();
  assert.match(batch,/考卷 · 3 页/);assert.match(batch,/第 2 题/);assert.match(batch,/反馈/);
});

test('operator detail shows measured model and queue times and leaves missing phases empty',async()=>{
  const t0=1700000000000;
  const detail={...item,acceptedAt:t0,attempts:[{attempt:"synthetic",group:1,stage:"review",pages:4,
    startedAt:t0+2300,requestAt:t0+2510,headersAt:t0+5600,firstTextAt:t0+7700,visibleAt:t0+16200,receivedAt:t0+24100,
    finishedAt:t0+24200,outcome:"success",status:200},{stage:"review",startedAt:t0+2300,status:403,
      outcome:"failure",category:"access_denied",code:"<unsafe>"}]};
  const html=await activityPage({detail},url('?ref=test')).text();
  assert.match(html,/受理至首次执行 · 2 秒/);
  assert.equal(html.split("响应头至首段模型正文").length-1,1);
  assert.match(html,/4 张/);assert.match(html,/&lt;unsafe&gt;/);assert.doesNotMatch(html,/<unsafe>/);
  assert.equal(html.split("接收完整输出").length-1,1);
});

test("batch experience distinguishes upload, server availability, actual display and later visits",async()=>{
  const t0=1700000000000,detail={...item,action:"batch_exam",batchExperience:{goal:"report",started:t0,
    uploadMs:1200,available:t0+35000,seen:t0+90000,mode:"returned",clientMs:null}};
  const html=await activityPage({detail},url("?ref=test")).text();
  assert.match(html,/考卷整份报告/);assert.match(html,/提交至页图上传完毕/);assert.match(html,/35 秒/);
  assert.match(html,/返回或其他设备查看/);assert.match(html,/提交至屏幕显示<\/dt><dd>未记录/);
});

test('overview separates recovered events, failures and in-flight duration without counting retries as events',async()=>{
  const now=Date.now();
  const listing={items:[
    {...item,acceptedAt:now-70_000,ref:'oldest',status:'pending'},
    {...item,acceptedAt:now-20_000,ref:'next',status:'pending'},
    {...item,acceptedAt:now-40_000,ref:'recovered',operation:{recovered:1,retries:6}},
    {...item,acceptedAt:now-50_000,ref:'failed',status:'failed',operation:{recovered:0,retries:5}}
  ],nextCursor:'more'};
  const html=await activityPage({listing},url('?action=solve&cursor=3')).text();
  assert.match(html,/本页 4 条/);
  assert.match(html,/href="#event-recovered" aria-label="重试后恢复 1 条/);
  assert.match(html,/href="#event-failed" aria-label="失败 1 条/);
  assert.match(html,/在途最久<\/dt><dd><a href="\/ops\/activity\?action=solve&amp;cursor=3&amp;ref=oldest">1 分 /);
  assert.ok(html.indexOf('本页概况') < html.indexOf('活动列表'));
});

test('incomplete observations remain unknown and the daily summary stays separate from paginated rows',async()=>{
  const listing={items:[item,{...item,ref:'other',status:'pending',operation:null}]};
  const daily={day:'2026-12-08',activeAccounts:1,accounts:[],statuses:{failed:2},recovered:3,longWait:4,truncated:true};
  const html=await activityPage({listing,daily},url('?day=2026-12-08')).text();
  assert.match(html,/失败 2 条 · 重试后恢复 3 条 · 等待过长 4 条/);
  assert.match(html,/此日仅覆盖部分时段/);
  assert.match(html,/本页 2 条 · 发起时间不完整/);
  assert.match(html,/重试后恢复<\/dt><dd>未知/);
  assert.match(html,/在途最久<\/dt><dd>未知/);
  assert.doesNotMatch(html,/本页概况[\s\S]*?href="[^"]*ref=other">0 秒/);
});
