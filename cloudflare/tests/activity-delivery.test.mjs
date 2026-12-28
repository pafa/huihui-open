import test from "node:test";
import assert from "node:assert/strict";
import {ActivityDelivery} from "../src/activity-delivery.js";
import {ActivityStore} from "../src/activity-store.js";
import {NotebookStore} from "../src/notebook.js";
import {makeSqlStorage} from "./sql-storage.mjs";

const webhook="https://hooks.slack.com/services/T000FIXTURE/B000FIXTURE/NotARealWebhook";
const ref="2".repeat(24), account="3".repeat(24), epoch=Date.parse("2026-01-03T00:00:00Z");
const row=(overrides={})=>({seq:1,ref,accountRef:account,action:"solve",status:"success",at:epoch,
  durationMs:6000,subject:"数学",topics:["函数","<@private-student>"],answer:"PRIVATE CONTENT",...overrides});
const report=()=>({total:1,activeAccounts:1,counts:{solve:1},accounts:[{accountRef:account,accountName:"PRIVATE NAME",counts:{solve:1}}]});

function fixture(t,{url=webhook,real=false}={}) {
  const db=makeSqlStorage(); t.after(()=>db.close());
  const store=new NotebookStore(db), events=[], signals=[], calls=[], days=[], responses=[];
  let clock=epoch;
  const activity=real ? new ActivityStore(store) : {
    operation(){return null;},
    latestEvent(id){return events.findLast(e=>e.ref===id);},
    delivery({after}) {const items=events.filter(x=>x.seq>after);return {items,nextCursor:items.at(-1)?.seq??after};},
    incidentSignals(){return {items:signals,nextCursor:null};},
    daily(day){days.push(day);return report();},
  };
  const ports={now:()=>clock,sleep:async ms=>{clock+=ms;},send:async (url,opts)=>{
    calls.push({url,opts,text:JSON.parse(opts.body).text,time:clock});
    return (responses.shift()||(()=>new Response("ok")))();
  }};
  const create=(destination=url, host="campus.example")=>new ActivityDelivery(store,activity,
    {PUBLIC_HOST:host,HUIHUI_ACTIVITY_SLACK_WEBHOOK:destination},ports);
  return {db,store,activity,events,signals,calls,days,responses,create,job:create(),advance:ms=>{clock+=ms;}};
}

test("real SQLite feed suppresses an obsolete failure when a manual retry already succeeded", async t=>{
  const f=fixture(t,{real:true});
  const uid="synthetic-account",rid=crypto.randomUUID(),eid=crypto.randomUUID();
  const input={uid,rid,eid,ref,action:"followup",labels:{subject:"数学",topics:["函数","PRIVATE CONTENT"]}};
  f.activity.track({...input,status:"pending"});
  f.activity.track({...input,status:"failed",reason:"timeout"});
  f.activity.track({...input,status:"pending"});
  f.activity.track({...input,status:"success"});
  await f.job.tick(); await f.create().tick();
  const turns=f.calls.filter(c=>c.text.includes(" · 追问 · "));
  assert.equal(turns.length,1);
  assert.match(turns[0].text,/完成/);
  assert.doesNotMatch(turns[0].text,/失败|实际处理|总耗时/);
  for(const c of f.calls) {
    assert.equal(c.url,webhook);assert.equal(c.opts.redirect,"manual");
    assert.doesNotMatch(c.text,/PRIVATE|synthetic-account|hooks\.slack|xox/);
    assert.equal(JSON.parse(c.opts.body).unfurl_links,false);
  }
  assert.ok(turns[0].text.includes("数学 · 函数")); assert.ok(turns[0].text.endsWith("https://campus.example/ops/activity?ref="+ref));
  assert.ok(f.calls.every((c,i)=>i===0 || c.time>=f.calls[i-1].time+1000));
});

test("independent instances honor the in-flight lease; stale acknowledgements cannot confirm a reclaimed row", async t=>{
  const f=fixture(t); f.events.push(row()); let release;
  const gate=new Promise(resolve=>{release=resolve;});
  f.responses.push(async()=>{await gate;return new Response("ok");});
  const first=f.job.tick();
  await new Promise(resolve=>setImmediate(resolve));
  await f.create().tick(); assert.equal(f.calls.length,1);
  release(); await first;
  const duplicateRefMessages=f.calls.filter(c=>c.text.includes("?ref="+ref)); assert.equal(duplicateRefMessages.length,1);
  f.job.enqueue("crash","test",epoch);f.advance(2000);
  const lost=f.job.claim();assert.ok(lost);
  f.advance(61000);const next=f.create().claim();assert.equal(lost.id,next.id);
  f.job.finish(lost,{ok:true});
  assert.equal(f.store.one("SELECT state FROM activity_slack_queue WHERE id=?",lost.id).state,"pending");
  f.job.finish(next,{ok:true});
  assert.equal(f.store.one("SELECT state FROM activity_slack_queue WHERE id=?",next.id).state,"sent");
});

test("429 Retry-After gates the entire webhook across cron restarts, and a transient outage backs off", async t=>{
  const f=fixture(t);f.events.push(row());
  f.responses.push(()=>new Response("rate limited",{status:429,headers:{"retry-after":"90"}}));
  await f.job.tick(); assert.equal(f.job.status().lastError,"rate_limit");
  f.advance(89000);await f.create().tick();assert.equal(f.calls.length,1);
  f.advance(1000);f.responses.push(()=>{throw new Error("contains a secret");});
  await f.job.tick();assert.equal(f.job.status().lastError,"connection");assert.equal(f.calls.length,2);
  f.advance(60001);await f.job.tick();assert.equal(f.calls.length,2);
  f.advance(60000);await f.job.tick();assert.equal(f.job.status().pending,0);assert.equal(f.job.status().lastError,null);
  assert.equal(f.calls[0].text,f.calls[1].text);assert.equal(f.calls[1].text,f.calls[2].text);
  assert.ok(f.job.status().lastDeliveredAt);
});

test("delivery requires a configured public hostname and never trusts URL components", async t=>{
  const f=fixture(t);
  for (const host of [null,"","example.test/redirect","guest@campus.example","campus.example\n","https://campus.example"]) {
    assert.equal(f.create(webhook,host).status().configured,false);
  }
  f.events.push(row());
  await f.create(webhook,"another.test").tick();
  assert.ok(f.calls.some(c=>c.text.endsWith("https://another.test/ops/activity?ref="+ref)));
  assert.ok(f.calls.every(c=>!c.text.includes("campus.example")));
});

test("reported slack errors are bounded machine codes, and an invalid destination cannot be called", async t=>{
  const f=fixture(t,{url:"https://hooks.slack.com.evil.invalid/services/T1/B1/key"});
  f.events.push(row({subject:"<@everyone>",topics:["PRIVATE"],reason:"PRIVATE"}));
  await f.job.tick();assert.equal(f.calls.length,0);assert.equal(f.job.status().configured,false);
  assert.ok(f.store.sql.exec("SELECT body FROM activity_slack_queue").toArray().every(x=>!x.body.includes("PRIVATE")));
  for(const bad of [webhook+"?redirect=x",webhook+"\n","http://hooks.slack.com/services/T1/B1/key",
    "https://hooks.slack.com@other.test/services/T1/B1/key"]) assert.equal(f.create(bad).status().configured,false);
  const repaired=f.create(webhook);
  f.responses.push(()=>new Response("PRIVATE CONTENT",{status:400}));await repaired.tick();
  assert.equal(repaired.status().failed,1);assert.equal(repaired.status().lastError,"payload_rejected");
});

test("long-running jobs and browser friction merge within an account/action and close only after the group clears", async t=>{
  const f=fixture(t);const a=row({status:"pending",at:epoch-61000,durationMs:61000,errorVisible:1,manualRetry:1});
  const b={...a,ref:"4".repeat(24),seq:2}; f.signals.push(a,b);
  await f.job.tick();f.advance(60000);await f.job.tick();
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会提醒")).length,3);
  a.status="success";f.advance(60000);await f.create().tick();
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会恢复")).length,0);
  b.status="success";f.advance(60000);await f.job.tick();f.advance(60000);await f.job.tick();
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会恢复")).length,3);
});

test("previous Shanghai day is reported once at 08:00 and date-based catch-up survives restart", async t=>{
  const f=fixture(t);f.advance(-1000);await f.job.tick();
  assert.deepEqual(f.days,["2026-01-01"]);
  f.advance(1500);await f.create().tick();await f.job.tick();assert.deepEqual(f.days,["2026-01-01","2026-01-02"]);
  f.advance(2*86400000);await f.job.tick();await f.job.tick();
  assert.deepEqual(f.days,["2026-01-01","2026-01-02","2026-01-03","2026-01-04"]);
  for(const c of f.calls) assert.doesNotMatch(c.text,/PRIVATE/);
});

test("queue remains atomic when a feed or daily report fails in the middle of collection", async t=>{
  const f=fixture(t);f.events.push(row());const original=f.activity.daily;
  f.activity.daily=()=>{throw Error("temporary");};await assert.rejects(()=>f.job.tick());
  assert.equal(f.job.status().pending,0);assert.equal(f.store.one("SELECT cursor FROM activity_slack_state").cursor,0);
  assert.equal(f.calls.length,0);f.activity.daily=original;await f.create().tick();assert.equal(f.calls.length,2);
});

test("an authenticated success cannot claim recovery for an anonymous limiter; quiet windows re-arm notifications", async t=>{
  const f=fixture(t);
  const limit=row({action:"rate_limit",accountRef:"",reason:"rate_limit",status:"failed"});
  f.events.push(limit,row({seq:2,ref:"5".repeat(24),action:"login"}));
  await f.job.tick();assert.equal(f.calls.filter(c=>c.text.startsWith("会会提醒")).length,1);
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会恢复")).length,0);
  f.advance(25*3600000);f.events.push({...limit,ref:"6".repeat(24),at:epoch+25*3600000,seq:3});
  await f.job.tick();assert.equal(f.calls.filter(c=>c.text.startsWith("会会提醒")).length,2);
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会恢复")).length,0);
});

test("a rejected or missing webhook does not lose the backlog and a repaired webhook resumes it", async t=>{
  const f=fixture(t);f.events.push(row());
  f.responses.push(()=>new Response("This body might contain a sensitive value",{status:404}));
  await f.job.tick();
  assert.equal(f.job.status().lastError,"webhook_unavailable");assert.equal(f.job.status().retrying,1);
  f.advance(3600000);
  f.responses.push(()=>new Response("x".repeat(50000)));
  await f.job.tick();assert.equal(f.job.status().lastError,"upstream");
  f.advance(120000);await f.job.tick();assert.equal(f.job.status().pending,0);
  assert.equal(f.job.status().failed,0);assert.equal(f.job.status().lastError,null);
  assert.equal(f.calls[0].text,f.calls[2].text);
});

test("expired undelivered notifications leave a redacted failure receipt; later reports carry current backlog", async t=>{
  const f=fixture(t,{url:""});const disabled=f.job;f.events.push(row());
  await disabled.tick();assert.equal(disabled.status().pending,2);
  f.advance(31*86400000);await disabled.tick();
  assert.equal(disabled.status().failed,2);
  assert.equal(f.store.one("SELECT COUNT(*) AS n FROM activity_slack_queue WHERE state='failed' AND body<>''").n,0);
});

test("a background 429 recovered before the next poll produces one retrospective and no stale 'open' alert", async t=>{
  const f=fixture(t);
  f.signals.push(row({rateLimited:1,recovered:1,manualRetry:1,reason:""}));
  f.events.push(row());await f.job.tick();f.advance(60000);await f.create().tick();
  assert.equal(f.calls.filter(c=>c.text.startsWith("操作已完成") && c.text.includes("触发限流") && c.text.includes("学生手动重试")).length,1);
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会提醒")).length,0);
});

test("a long wait ending in failure never produces a success recovery claim", async t=>{
  const f=fixture(t);const event=row({at:epoch-301000,durationMs:301000,status:"pending",action:"batch_exam"});
  f.signals.push(event);await f.job.tick();f.advance(60000);
  event.status="failed";await f.job.tick();
  assert.equal(f.calls.filter(c=>c.text.startsWith("等待已结束，操作失败")).length,1);
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会恢复")).length,0);
});

test("batch and daily breakdowns use numeric projections only, retaining every account across bounded Slack pages", async t=>{
  const f=fixture(t);
  const counts={materials:1,actions:2,pages:4,items:16,correct:9,wrong:5,uncertain:2,suggestion:3,dismissed:1,corrected:2,confirmed:1,title:"PRIVATE TITLE"};
  const breakdown={batches:{exam:counts,homework:counts},mastery:{familiar:2,unfamiliar:1},reviewCount:3};
  f.activity.daily=()=>({...report(),...breakdown,accounts:Array.from({length:40},(_,i)=>({...breakdown,
    accountRef:i.toString(16).padEnd(24,"a"),counts:{solve:1},accountName:"PRIVATE NAME"}))});
  f.events.push(row({action:"batch_homework",batchCounts:counts}));
  await f.job.tick();
  const turn=f.calls.find(c=>c.text.includes("?ref="+ref)).text;
  assert.match(turn,/4页 · 16题 · 9题正确 · 5题错误 · 2题待核/);
  const pages=f.calls.filter(c=>c.text.startsWith("会会使用日报")).map(c=>c.text);
  assert.ok(pages.length>1);assert.ok(pages.every(page=>page.length<=3300));
  const daily=pages.join("\n"); assert.match(daily,/账号 27aaaaaa/);
  assert.match(daily,/已熟悉 2、还不会 1/);assert.match(daily,/复习 3 次/);
  assert.match(daily,/作业 1份材料 · 2次处理/);assert.match(daily,/考卷 1份材料 · 2次处理/);
  assert.doesNotMatch(turn+daily,/PRIVATE/);
});

test("turn notifications use measured first displayable output and browser evidence from the matching attempt only", async t=>{
  const f=fixture(t);const first=ref, cached="b".repeat(24), older="c".repeat(24), missing="d".repeat(24);
  const measured={acceptedAt:epoch-6000,firstOutputAt:epoch-4000,completedAt:epoch,retries:2,recovered:1,answerVisible:1,raw:"PRIVATE"};
  f.activity.operation=id=>id===missing ? null : id===cached ? {...measured,firstOutputAt:epoch,retries:0,recovered:0,answerVisible:0} : measured;
  f.activity.processingTime=event=>event.ref===first ? {ms:4500,firstMs:1500} : null;
  f.events.push(row(),row({seq:2,ref:cached}),row({seq:3,ref:older,status:"failed",at:epoch-5000}),row({seq:4,ref:missing}));
  await f.job.tick();
  const text=id=>f.calls.find(c=>c.text.endsWith("?ref="+id)).text;
  assert.match(text(first),/本轮实际处理 4.5 秒/);
  assert.match(text(first),/首段处理 1.5 秒 · 累计自动重试 2 次 · 后台已恢复 · 浏览器已显示/);
  assert.doesNotMatch(text(cached),/总耗时|实际处理/);
  assert.match(text(cached),/首段耗时未知 · 累计自动重试 0 次 · 浏览器显示未知/);
  for(const id of [older,missing]) assert.match(text(id),/首段耗时未知 · 自动重试次数未知 · 浏览器显示未知/);
  assert.doesNotMatch(text(first),/PRIVATE/);
});

test("homework alerts at its first verdict deadline, closes before the batch ends and deduplicates", async t=>{
  const f=fixture(t);
  const e=row({action:"batch_homework",status:"pending",durationMs:65000,goal:"first",goalMs:65000,goalEnded:0});
  f.signals.push(e);
  await f.job.tick();
  f.advance(60000);await f.create().tick();
  assert.equal(f.calls.filter(c=>c.text.includes("会会提醒 · 作业首题等待")).length,1);
  e.goalEnded=1;e.goalMs=75000;
  f.advance(60000);await f.job.tick();
  f.advance(60000);await f.job.tick();
  assert.equal(f.calls.filter(c=>c.text.includes("会会恢复 · 作业首题等待")).length,1);
  assert.equal(f.calls.filter(c=>c.text.includes("曾出现")).length,0);
});

function grading(t,action="batch_homework") {
  const f=fixture(t,{real:true});
  t.mock.method(Date,"now",()=>f.job.now());
  const uid="private-student",bid=crypto.randomUUID(),source={ref,uid,bid,action};
  f.store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",uid,uid,uid);
  function track(value,reason="",due=0,step="review") {
    const status=value==="ready" ? "success" : value==="failed" ? "failed" : "pending";
    f.store.sql.exec(`INSERT INTO study_batches(uid,id,body) VALUES(?,?,?)
      ON CONFLICT(uid,id) DO UPDATE SET body=excluded.body`,uid,bid,JSON.stringify({status:value,_job:{due,action:step},title:"PRIVATE CONTENT"}));
    f.activity.track({...source,value,status,reason,at:f.job.now(),batchCounts:{pages:2,title:"PRIVATE CONTENT"}});
  }
  track("queued");
  f.activity.reviewCheckpoint(ref,epoch,action==="batch_homework"?"first":"report",null);
  return {...f,track,messages:()=>f.calls.filter(c=>c.text.endsWith("?ref="+ref)).map(c=>c.text)};
}

test("a paused homework preempts summaries, escalates once after ten minutes despite repeated failures and recovers once",async t=>{
  const f=grading(t);
  f.advance(60000);
  await f.job.tick();
  assert.match(f.messages()[0],/作业首题等待超过 1 分钟/);
  f.advance(30000);
  for(let i=0;i<9;i++) f.job.enqueue("other/"+i,"常规汇总",f.job.now());
  const before=f.calls.length,stopped=f.job.now();
  f.track("failed","invalid_output");
  await f.create().tick();
  assert.match(f.calls[before].text,/^会会告警 · 需要处理/);
  assert.match(f.messages()[1],/批改作业 · 整份核对 · 处理暂停，已停止自动重试/);
  assert.match(f.messages()[1],/模型结果无效。请检查结果校验记录/);
  for(let i=0;i<4;i++) {
    f.advance(30000);f.track("processing");f.track("failed","invalid_output");
    await f.create().tick();
  }
  f.advance(stopped+599999-f.job.now());await f.create().tick();
  assert.equal(f.messages().length,2);
  f.advance(1);await f.create().tick();
  assert.match(f.messages()[2],/暂停后 10 分钟仍未完成/);
  f.advance(3600000);await f.create().tick();
  assert.equal(f.messages().length,3);
  f.track("processing");f.track("ready");
  await f.create().tick();f.advance(60000);await f.create().tick();
  assert.equal(f.messages().length,4);
  assert.match(f.messages()[3],/^会会恢复 · 暂停的任务已完成/);
  assert.match(f.messages()[3],/2页/);
  assert.doesNotMatch(f.messages().join(""),/PRIVATE|private-student/);
});

test("a retry accepted before cron reports the actual queue state and never flags a lease as a planned retry",async t=>{
  const f=grading(t,"batch_exam");
  f.advance(9000);f.track("failed","PRIVATE CONTENT");
  f.advance(1000);f.track("queued","",epoch+120000,"PRIVATE STEP");
  await f.create().tick();
  assert.match(f.messages()[0],/整理考卷 · 后台已排队，预计 08:02 重试/);
  assert.doesNotMatch(f.messages()[0],/PRIVATE|处理暂停|停止自动重试/);
  f.advance(600000);f.track("processing","",epoch+900000);
  await f.create().tick();
  assert.match(f.messages()[1],/后台正在继续核对/);
  assert.doesNotMatch(f.messages()[1],/预计|停止自动重试/);
  assert.equal(f.messages().length,2);
});

test("a delayed first collection sends only the escalation and a Slack retry never replays a recovered pause",async t=>{
  const f=grading(t,"batch_exam");
  f.track("failed","access_denied",0,"recheck");
  f.advance(600000);
  f.responses.push(()=>new Response("rate limited",{status:429,headers:{"retry-after":"90"}}));
  await f.job.tick();
  assert.equal(f.messages().length,1);
  assert.match(f.messages()[0],/暂停后 10 分钟仍未完成/);
  assert.match(f.messages()[0],/单题复核 · 处理暂停/);
  f.advance(10000);f.track("processing");f.track("ready");
  await f.create().tick();
  assert.equal(f.messages().length,1);
  f.advance(80000);await f.create().tick();
  assert.equal(f.messages().length,2);
  assert.match(f.messages()[1],/会会恢复 · 暂停的任务已完成/);
});

test("an appended review on the same paper does not inherit the old pause reminder",async t=>{
  const f=grading(t,"batch_exam");
  f.track("failed","invalid_output");
  await f.create("").tick();
  assert.equal(f.messages().length,0);
  f.advance(600000);
  f.store.sql.exec("UPDATE study_batches SET body=?",JSON.stringify({status:"processing",_job:{action:"review",startedAt:f.job.now()}}));
  await f.create().tick();
  assert.equal(f.messages().length,0);
  assert.equal(f.store.one("SELECT resolved FROM activity_slack_issues WHERE kind='batchPause'").resolved,epoch+600000);
});

test("success before cron, old failures and a recovered webhook backlog never resend a stale pause",async t=>{
  const f=grading(t);
  f.track("failed","timeout");f.track("processing");f.track("ready");
  await f.create().tick();
  assert.equal(f.messages().length,1);
  assert.match(f.messages()[0],/批改作业 · 完成/);
  assert.doesNotMatch(f.messages()[0],/暂停|失败/);
  const other={uid:"synthetic",action:"batch_exam",ref:"a".repeat(24),status:"failed",reason:"timeout",value:"failed"};
  f.activity.track({...other,at:epoch-86400001});
  f.advance(60000);await f.create().tick();
  assert.ok(f.calls.every(c=>!c.text.includes(other.ref)));
  const warm={...other,ref:"b".repeat(24)};
  f.activity.track(warm);await f.create("").tick();
  f.advance(600000);await f.create("").tick();
  f.activity.track({...warm,status:"success",value:"ready",reason:""});
  await f.create().tick();
  const messages=f.calls.filter(c=>c.text.endsWith("?ref="+warm.ref));
  assert.equal(messages.length,1);assert.match(messages[0].text,/^会会恢复/);
});

test("critical model warnings bypass unsent summaries and reuse only committed hourly claims",async t=>{
  const f=fixture(t);
  const causes=["authentication","access_denied","quota","not_configured"];
  for (const cause of [...causes,"PRIVATE CONTENT"]) {
    f.store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES(?,?)","last-operation-alert:"+cause,String(epoch));
  }
  for (let i=0;i<12;i++) f.job.enqueue("turn/"+i,"常规汇总",epoch);
  await f.job.tick();
  assert.ok(f.calls.slice(0,4).every(c=>c.text.startsWith("会会运维 · ") && !c.text.includes("PRIVATE")));
  assert.equal(f.calls[4].text,"常规汇总");
  f.advance(60000);
  await f.create().tick();
  assert.equal(f.calls.filter(c=>c.text.startsWith("会会运维")).length,4);
});

test("eligible learning and paper queues alert and recover independently across restarts",async t=>{
  const f=fixture(t,{real:true});
  const {sql}=f.store;
  sql.exec("CREATE TABLE learning_jobs(uid,rid,eid,state,accepted_ms)");
  sql.exec("CREATE TABLE learning_attempts(uid,rid,eid,due)");
  sql.exec("INSERT INTO learning_jobs VALUES('s','r','e','queued',?),('s','r','a','running',?),('s','r','b','queued',?)",
    epoch-120000,epoch-180000,epoch-180000);
  sql.exec("INSERT INTO learning_attempts VALUES('s','r','b',?)",epoch+600000);
  sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES('s','s','s',zeroblob(16),zeroblob(32))");
  const body={status:"queued",title:"PRIVATE CONTENT",_job:{queuedAt:epoch-300000}};
  sql.exec("INSERT INTO study_batches(uid,id,body) VALUES('s','paper',?)",JSON.stringify(body));
  f.activity.track({action:"batch_exam",uid:"s",bid:"paper",status:"pending",value:"queued",at:epoch-300000,ref});
  await f.job.tick();f.advance(60000);await f.create().tick();
  const notices=()=>f.calls.filter(c=>c.text.startsWith("会会运维")).map(c=>c.text);
  assert.equal(notices().length,2);
  assert.match(notices()[0],/解题与练习积压 · 等待 1 项/);
  assert.match(notices()[1],/作业与考卷积压 · 等待 1 项/);
  sql.exec("UPDATE learning_jobs SET state='running' WHERE eid='e'");
  f.advance(60000);await f.create().tick();
  assert.match(notices()[2],/解题与练习队列已低于告警线/);
  sql.exec("UPDATE study_batches SET body=?",JSON.stringify({...body,status:"processing"}));
  f.advance(60000);await f.create().tick();
  assert.equal(notices().length,4);
  assert.match(notices()[3],/作业与考卷队列已低于告警线/);
  assert.doesNotMatch(notices().join(""),/PRIVATE/);
});

test("an offline notification queue emits a redacted log before Slack recovers and drains in order",async t=>{
  const logs=[];
  t.mock.method(console,"warn",entry=>logs.push(entry));
  const f=fixture(t,{url:""});
  f.job.enqueue("turn/1","未送达的例行汇总",epoch);
  f.advance(300000);await f.job.tick();await f.create().tick();
  // The due daily report shares the destination with the outstanding summary.
  assert.deepEqual(logs,[{message:"huihui.delivery_queue",state:"backlog",count:2,oldestMs:300000}]);
  await f.create(webhook).tick();f.advance(60000);await f.create(webhook).tick();
  assert.match(f.calls[0].text,/通知投递积压/);
  assert.match(f.calls.at(-1).text,/通知投递队列已低于告警线/);
  assert.equal(logs.at(-1).state,"recovered");
  assert.equal(f.job.status().pending,0);
});

test("immediate dispatch picks a static validation reason and cron never re-sends this pause",async t=>{
  const f=grading(t);
  f.track("failed","invalid_output");
  f.store.sql.exec("INSERT INTO activity_attempt_timing(ref,attempt,started,body) VALUES(?,?,?,?)",ref,"first",epoch,
    JSON.stringify({category:"invalid_output",validation:"number_gap",message:"PRIVATE"}));
  f.job.registerError(ref,"invalid_output");await f.job.drain(true);
  assert.equal(f.messages().length,1);
  assert.equal(f.calls[0].time,epoch);
  assert.match(f.messages()[0],/存在未经确认的跳号/);
  assert.doesNotMatch(f.messages()[0],/PRIVATE/);
  f.advance(60000);await f.create().tick();f.job.registerError(ref,"invalid_output");await f.job.drain(true);
  assert.equal(f.messages().length,1);
});

function span(f,start,end,id=crypto.randomUUID()) {
  f.store.sql.exec("INSERT INTO activity_attempt_timing(ref,attempt,started,body) VALUES(?,?,?,?)",ref,id,epoch+start,
    JSON.stringify(end==null ? {} : {finishedAt:epoch+end}));
}

test("a resumed homework reports the last 31.5 seconds, never the 8554.5 seconds since submission",async t=>{
  const f=grading(t);
  span(f,300,90000);
  f.advance(90000);f.track("failed","timeout");
  f.job.registerError(ref,"timeout");await f.job.drain(true);
  f.advance(8522811-90000);f.track("queued");
  span(f,8523050,8554538);
  f.advance(31727);f.track("ready");
  await f.create().tick();
  const recovery=f.messages().find(text=>text.startsWith("会会恢复"));
  assert.match(recovery,/本轮实际处理 31.5 秒/);
  assert.doesNotMatch(recovery,/8554|长等待|处理较久|总耗时/);
  assert.equal(f.activity.delivery().items.at(-1).durationMs,8554538);
});

test("active intervals merge overlaps, exclude retry waits and respect each terminal cursor, even on delayed collection",t=>{
  const f=grading(t,"batch_exam");
  span(f,2000,5000);span(f,9000,15000);
  f.advance(16000);f.track("failed","timeout");
  f.advance(5384000);f.track("processing");
  span(f,5402000,5409000);span(f,5405000,5412000);span(f,5420000,5426000);
  f.advance(25000);f.track("ready");
  const [old,current]=f.activity.delivery().items;
  assert.deepEqual(f.activity.processingTime(old,epoch+11000),{ms:9000,firstMs:5000,partial:false});
  assert.deepEqual(f.activity.processingTime(current,epoch+5422000),{ms:15000,firstMs:12000,partial:false});
  assert.equal(f.activity.processingTime(current,epoch+3000).firstMs,null);
  span(f,5416000,null);
  assert.deepEqual(f.activity.processingTime(current,epoch+5422000),{ms:15000,firstMs:null,partial:true});
  f.store.sql.exec("UPDATE activity_attempt_timing SET body='broken' WHERE ref=?",ref);
  assert.equal(f.activity.processingTime(current),null);
});

test("first automatic failure alerts before cron, repeated failures coalesce, then a pause escalates",async t=>{
  const f=grading(t);
  f.job.enqueue("turn/older","例行摘要",epoch);
  f.job.registerError(ref,"timeout");await f.job.drain(true);
  assert.equal(f.calls[0].time,epoch);
  assert.match(f.messages()[0],/^会会告警 · 后台仍在处理[\s\S]*批改作业 · 模型超时/);
  f.create().registerError(ref,"PRIVATE");await f.create().drain(true);
  assert.equal(f.calls.length,1);
  f.track("failed","invalid_output");
  f.job.registerError(ref,"invalid_output");await f.job.drain(true);
  assert.match(f.messages()[1],/^会会告警 · 需要处理/);
  assert.equal(f.calls[1].time,epoch+1000);
  f.advance(60000);await f.create().tick();
  assert.equal(f.messages().length,2);
  assert.doesNotMatch(f.messages().join(""),/private-student|PRIVATE/);
});

test("a retry alert that hit Slack rate limiting is retired if grading has since recovered",async t=>{
  const f=grading(t,"batch_exam");
  f.responses.push(()=>new Response("",{status:429,headers:{"retry-after":"90"}}));
  f.job.registerError(ref,"PRIVATE");await f.job.drain(true);
  assert.match(f.messages()[0],/原因待核查/);
  assert.doesNotMatch(f.messages()[0],/PRIVATE/);
  f.advance(20000);span(f,2000,4000);span(f,13000,20000);f.track("ready");
  await f.create().tick();assert.equal(f.messages().length,1);
  f.advance(70000);await f.create().tick();
  assert.equal(f.messages().length,2);
  assert.match(f.messages()[1],/^会会恢复[\s\S]*实际处理 9 秒/);
  assert.equal(f.job.status().pending,0);
});

test("a failed followup is urgent and idempotent across fast path and cron, then a fresh run gets its own timing",async t=>{
  const f=fixture(t,{real:true});
  t.mock.method(Date,"now",()=>f.job.now());
  const event={uid:"PRIVATE",rid:"r",eid:"e",ref,action:"followup"};
  f.activity.track({...event,status:"pending"});
  span(f,1000,4500);
  f.advance(4500);f.activity.track({...event,status:"failed",reason:"authentication"});
  f.job.registerError(ref,"authentication");await f.job.drain(true);
  assert.match(f.calls[0].text,/^会会告警 · 需要处理[\s\S]*追问 · 失败 · 本轮实际处理 3.5 秒 · 模型凭据/);
  assert.doesNotMatch(f.calls[0].text,/PRIVATE/);
  f.advance(60000);await f.create().tick();
  assert.equal(f.calls.filter(c=>c.text.includes(ref)).length,1);
  f.advance(3600000);f.activity.track({...event,status:"pending"});
  const start=f.job.now()-epoch;
  span(f,start+1000,start+3500);span(f,start+8000,start+12000);
  f.advance(12000);f.activity.track({...event,status:"success"});
  await f.create().tick();
  const last=f.calls.filter(c=>c.text.includes(ref)).at(-1).text;
  assert.match(last,/追问 · 完成 · 本轮实际处理 6.5 秒/);
  assert.doesNotMatch(last,/长等待|处理较久|总耗时/);
});

test("after a manual resume stale pauses expire and a second run can independently alert and stop",async t=>{
  const f=grading(t);
  f.job.registerError(ref,"connection");await f.job.drain(true);
  f.advance(3000);f.track("failed","connection");
  f.responses.push(()=>new Response("",{status:429,headers:{"retry-after":"30"}}));
  f.job.registerError(ref,"connection");await f.job.drain(true);
  f.advance(5000);f.track("queued");
  const resumed=f.job.now();
  f.advance(25000);await f.create().drain(true);
  assert.equal(f.messages().length,2);
  f.job.registerError(ref,"timeout");await f.job.drain(true);
  assert.match(f.messages()[2],/后台仍在处理[\s\S]*模型超时/);
  f.advance(2000);f.track("failed","timeout");
  f.store.sql.exec("UPDATE study_batches SET body=json_set(body,'$._job.queuedAt',?)",resumed);
  f.job.registerError(ref,"timeout");await f.job.drain(true);
  f.advance(60000);await f.create().tick();
  assert.equal(f.messages().length,4);
  assert.match(f.messages()[3],/需要处理[\s\S]*模型超时/);
});
