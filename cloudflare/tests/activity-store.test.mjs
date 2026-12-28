import test from "node:test";
import assert from "node:assert/strict";
import {NotebookStore} from "../src/notebook.js";
import {Learning} from "../src/learning.js";
import {Batches} from "../src/batches.js";
import {OperationMetrics, turnRef} from "../src/operation-metrics.js";
import {ActivityStore, safeActivityLabels, slowThresholdMs} from "../src/activity-store.js";
import {makeSqlStorage} from "./sql-storage.mjs";

const DAY=86400000, id=()=>crypto.randomUUID();
function fixture(t) {
  const storage=makeSqlStorage(),store=new NotebookStore(storage);
  t.after(()=>storage.close());
  for (const uid of ["a","b"]) store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",uid,"student-private-"+uid,uid);
  return {store,storage,activity:new ActivityStore(store)};
}
const photo=(store,uid)=>{
  const pid=id();store.putPicture(uid,pid,new Uint8Array([255,216,255,1]));return pid;
};
const date=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);

test("durable learning events, namespaced sources, legitimate ownership, privacy boundary and audit",t=>{
  const {store,activity,storage}=fixture(t),uid="a",rid=id(),eid=id(),next=id(),last=id();
  const cover=photo(store,uid),selected=photo(store,uid),unrelated=photo(store,uid),foreign=photo(store,"b");
  const original={id:rid,question:"private root text",recognizedQuestion:"private OCR",created:1,known:false,imageIds:[cover],events:[
    {id:eid,mode:"solve",created:1,reply:{answer:"private root answer",steps:[],tip:""}},
    {id:next,mode:"followup",message:"private selected question",created:2,imageIds:[selected]},
    {id:last,mode:"followup",message:"private future question",created:3,imageIds:[unrelated]},
  ]};
  store.put(uid,rid,original);
  const learning=new Learning({storage},{},store),ref=turnRef(uid,rid,next);
  const ev=store.get(uid,rid).events.find(e=>e.id===next);
  learning.cachedAnswer(uid,rid,ev,{answer:"private selected answer",steps:[],tip:""},Date.now()-25,
    {subject:"数学",topics:["函数","private selected question","https://example.test","导数"]});
  const reloaded=new ActivityStore(store), feed=reloaded.delivery();
  assert.equal(feed.items.length,1);assert.equal(feed.items[0].ref,ref);assert.ok(feed.items[0].durationMs>=25);
  assert.deepEqual(feed.items[0].topics,["函数","导数"]);
  assert.ok(!JSON.stringify(feed).includes("private"));assert.ok(!JSON.stringify(feed).includes(selected));
  const result=reloaded.detail(ref,"verified@test.invalid");
  assert.equal(result.message,ev.message);assert.equal(result.answer,"private selected answer");
  assert.equal(result.question,original.question);assert.equal(result.recognizedQuestion,original.recognizedQuestion);
  assert.equal(result.history.length,2);assert.deepEqual(result.pictures,[{id:cover},{id:selected}]);
  assert.deepEqual([...reloaded.image(ref,selected,"operator")],[255,216,255,1]);
  assert.equal(reloaded.image(ref,unrelated,"operator"),null);assert.equal(reloaded.image(ref,foreign,"operator"),null);
  assert.throws(()=>reloaded.detail(ref,""),/身份/);assert.throws(()=>reloaded.image(ref,selected,null),/身份/);
  const audit=reloaded.audit();assert.deepEqual(audit.items.map(r=>r.action),["image","detail"]);
  assert.ok(audit.items.every(r=>/^[0-9a-f]{24}$/.test(r.actor)));assert.ok(!JSON.stringify(audit).includes("verified@"));
  assert.equal(reloaded.list().items[0].operation.completedAt,result.operation.completedAt);
  reloaded.setLabels(uid,rid,{subject:"student text",topics:["private string"]});
  assert.deepEqual(reloaded.delivery().items[0].topics,[]);assert.equal(reloaded.delivery().items[0].subject,"");
  store.remove(uid,rid);assert.equal(reloaded.detail(ref,"operator").available,false);assert.equal(reloaded.image(ref,selected,"operator"),null);
  assert.equal(safeActivityLabels({subject:{},topics:[17,null]}).subject,"");
});

test("Shanghai acceptance cohorts, active buckets, login times, retries, monotonic delivery and stable cursors",t=>{
  const {store,activity}=fixture(t), metrics=new OperationMetrics(store);
  const midnight=Date.parse(date(Date.now())+"T00:00:00+08:00"),at=midnight-7200000,day=date(at),uid="a";
  activity.track({uid,action:"login",at});activity.track({uid,action:"login",at:at+1000});
  activity.track({action:"login",status:"failed",reason:"unsanitized input",at});
  const bucket=activity.track({uid,action:"active",at:at+100});
  assert.equal(activity.track({uid,action:"active",at:at+7000}),bucket);
  activity.track({uid:"b",action:"rate_limit",status:"failed",reason:"rate_limit",at});
  const rid=id(),eid=id(),common={uid,rid,eid,action:"followup"},ref=turnRef(uid,rid,eid);
  metrics.accept(ref,"followup",at);activity.track({...common,status:"pending",at});
  metrics.finish(ref,true,{modelCategory:"timeout"});activity.track({...common,status:"failed",at:at+61000,reason:"timeout"});
  metrics.feedback(uid,{recordId:rid,eventId:eid,signal:"error_visible"});metrics.feedback(uid,{recordId:rid,eventId:eid,signal:"manual_retry"});
  metrics.accept(ref,"followup",at+62000);activity.track({...common,status:"pending",at:at+62000});
  metrics.retry(ref,{modelCategory:"rate_limit"});metrics.finish(ref,false);activity.track({...common,status:"success",at:at+91000});
  metrics.feedback(uid,{recordId:rid,eventId:eid,signal:"answer_visible"});activity.track({...common,status:"success",at:at+92000});
  activity.setLabels(uid,rid,{subject:"数学",topics:["概率","敏感原文"]});
  activity.track({uid:"b",action:"login",at:midnight});
  assert.deepEqual(activity.daily(date(midnight)).counts,{login:1});
  const d=activity.daily(day),a=d.accounts.find(x=>x.accountRef===activity.accounts()[0].accountRef);
  assert.equal(d.total,6);assert.equal(d.accounts.length,2);assert.equal(d.activeAccounts,1);
  assert.equal(a.firstLoginAt,at);assert.equal(a.lastLoginAt,at+1000);assert.equal(a.lastActiveAt,at+7000);
  assert.equal(a.activeBuckets,1);assert.equal(a.longWait,1);assert.equal(a.recovered,1);assert.equal(a.retries,1);
  assert.equal(a.errorVisible,1);assert.equal(a.manualRetry,1);assert.equal(a.answerVisible,1);assert.deepEqual(a.topics,{概率:1});
  assert.deepEqual(d.statuses,{pending:0,success:4,failed:2});assert.deepEqual(d.reasons,{rate_limit:1});
  const sig=activity.incidentSignals(at+100000,{limit:1});assert.ok(sig.nextCursor);
  const sig2=activity.incidentSignals(at+100000,{after:sig.nextCursor});assert.equal(sig2.items[0].manualRetry,1);assert.equal(sig2.items[0].rateLimited,1);
  const page=activity.list({day,limit:2});assert.equal(page.items.length,2);
  assert.ok(activity.list({day,limit:2,cursor:page.nextCursor}).items.every(r=>!page.items.some(p=>p.ref===r.ref)));
  assert.equal(activity.list({day,accountRef:a.accountRef,action:"active",status:"success"}).items.length,1);
  const feed=activity.delivery(),turns=feed.items.filter(e=>e.ref===ref);
  assert.deepEqual(turns.map(x=>x.status),["failed","success"]);assert.deepEqual(turns.map(x=>x.reason),["timeout",""]);
  assert.equal(activity.delivery({after:feed.nextCursor}).items.length,0);
  assert.throws(()=>activity.list({action:"' OR 1"}));assert.throws(()=>activity.daily("2026-02-30"));assert.throws(()=>activity.list({cursor:"1e4"}));
  assert.throws(()=>activity.track({...common,uid:"b",ref}),/冲突/);
});

test("batch review transitions deduplicate processing callbacks and explicit retries retain their ref",t=>{
  const {store,activity}=fixture(t),batches=new Batches(store),uid="a",bid=id(),pid=photo(store,uid);
  const input={kind:"exam",title:"private batch",pages:[{pictureId:pid}]};
  batches.create(uid,bid,input);batches.create(uid,bid,input);
  let b=batches.require(uid,bid);b.status="processing";batches.save(uid,b);batches.save(uid,b);
  assert.equal(activity.list().items.length,1);assert.equal(activity.list().items[0].value,"processing");
  b.status="failed";batches.save(uid,b,b._job,"timeout");
  batches.action(uid,bid,{action:"retry",requestId:id()});b=batches.require(uid,bid);
  const prev=b._job;delete b._job;b.status="ready";batches.save(uid,b,prev);
  const feed=activity.delivery().items;assert.deepEqual(feed.map(e=>e.status),["failed","success"]);
  assert.equal(feed[0].ref,feed[1].ref);assert.deepEqual(feed.map(e=>e.value),["failed","ready"]);
  const current=activity.detail(feed[1].ref,"operator");assert.deepEqual(current.batch,{kind:"exam",status:"ready",pages:1,items:[]});
  assert.deepEqual([...activity.image(feed[1].ref,pid,"operator")],[255,216,255,1]);assert.ok(!JSON.stringify(feed).includes("private"));
  assert.equal(activity.incidentSignals(Date.now()).items.length,0);assert.equal(slowThresholdMs("batch_exam"),300000);
  assert.equal(slowThresholdMs("practice_generated"),120000);assert.equal(slowThresholdMs("solve"),60000);
});

test("activity is atomic and bounded, even with no later student writes to trigger retention",t=>{
  const {activity,store}=fixture(t),at=Date.now(),old=at-31*DAY;
  assert.throws(()=>store.storage.transactionSync(()=>{activity.track({uid:"a",action:"login",at});throw Error("rollback");}));
  assert.equal(activity.list().items.length,0);assert.equal(activity.delivery().items.length,0);
  activity.track({uid:"a",action:"login",at:old});activity.track({uid:"a",action:"active",at});
  assert.equal(activity.list().items.length,1);assert.equal(activity.delivery().items.length,1);
  activity.prune(at);assert.equal(store.one("SELECT COUNT(*) AS n FROM activity_events").n,1);
  assert.equal(store.one("SELECT COUNT(*) AS n FROM activity_sources").n,1);assert.equal(store.one("SELECT COUNT(*) AS n FROM activity_delivery").n,1);
  const a=activity.list().items[0];activity.detail(a.ref,"operator");
  store.sql.exec("UPDATE sqlite_sequence SET seq=25088 WHERE name='activity_events'");
  store.sql.exec("UPDATE sqlite_sequence SET seq=50176 WHERE name='activity_delivery'");
  store.sql.exec("UPDATE sqlite_sequence SET seq=6144 WHERE name='activity_audit'");
  const latest=activity.track({action:"review",uid:"b"});activity.detail(latest,"operator");
  assert.deepEqual(activity.list().items.map(r=>r.ref),[latest]);assert.deepEqual(activity.delivery().items.map(r=>r.ref),[latest]);
  assert.deepEqual(activity.audit().items.map(r=>r.ref),[latest]);
});

test("retries and browser acknowledgements outlive the weekly diagnostics ledger for the full activity window",t=>{
  const {store,activity}=fixture(t),metrics=new OperationMetrics(store),uid="a",rid=id(),eid=id(),old=Date.now()-19*DAY;
  const ref=turnRef(uid,rid,eid),event={uid,rid,eid,action:"solve"};
  activity.track({...event,status:"pending",at:old});metrics.accept(ref,"solve",old);
  metrics.retry(ref,{modelCategory:"timeout"});metrics.finish(ref,false);metrics.feedback(uid,{recordId:rid,eventId:eid,signal:"answer_visible"});
  activity.track({...event,status:"success",at:old+31000});
  const before=activity.list().items[0].operation;
  metrics.accept("another","solve",Date.now());
  assert.equal(store.one("SELECT ref FROM operation_metrics WHERE ref=?",ref),null);
  assert.deepEqual(activity.list().items[0].operation,before);
  assert.deepEqual(activity.detail(ref,"operator").operation,before);
  const day=activity.daily(date(old));assert.equal(day.retries,1);assert.equal(day.recovered,1);assert.equal(day.answerVisible,1);
});

test("a broken activity sink rolls back only telemetry, preserves the student's answer and logs only a fixed code",t=>{
  const {store,storage,activity}=fixture(t),learning=new Learning({storage},{},store),uid="a",rid=id(),eid=id();
  const turn={id:eid,mode:"solve",created:1};
  store.put(uid,rid,{id:rid,question:"private test question",created:1,known:false,events:[turn]});
  const refs=[];t.mock.method(console,"warn",(...args)=>refs.push(args));
  store.sql.exec("CREATE TRIGGER simulate_fault BEFORE INSERT ON activity_delivery BEGIN SELECT RAISE(ABORT,'private internal error'); END");
  const reply={answer:"private cached answer",steps:[],tip:""};
  assert.deepEqual(learning.cachedAnswer(uid,rid,turn,reply,Date.now()).data,reply);
  assert.deepEqual(store.get(uid,rid).events[0].reply,reply);
  assert.equal(activity.list().items.length,0);
  assert.deepEqual(refs,[[{message:"huihui.activity_capture_unavailable"}]]);
  assert.equal(activity.capture({uid,action:"unknown-private-action"}),null);
  assert.equal(refs.length,1);
  const batches=new Batches(store),pid=photo(store,uid),bid=id();
  batches.create(uid,bid,{kind:"homework",title:"private homework",pages:[{pictureId:pid}]});
  const b=batches.require(uid,bid),job=b._job;delete b._job;b.status="ready";batches.save(uid,b,job);
  assert.equal(batches.require(uid,bid).status,"ready");
});

test("daily packet counts deduplicate the same material while mastery direction and intentional review remain separate",t=>{
  const {activity,store}=fixture(t),uid="a",rid=id(),ref=id().replaceAll("-","").slice(0,24);
  activity.track({uid,rid,action:"mastery",value:"familiar"});activity.track({uid,rid,action:"mastery",value:"unfamiliar"});
  activity.track({uid,rid,action:"review",ref});activity.track({uid,rid,action:"review",ref});
  const batches=new Batches(store),bid=id(),pid=photo(store,uid);
  batches.create(uid,bid,{kind:"exam",title:"private packet",pages:[{pictureId:pid}]});
  const first=batches.require(uid,bid),review=first._job;delete first._job;
  first.status="ready";first.items=[{id:id(),status:"correct"},{id:id(),status:"wrong"},{id:id(),status:"uncertain"}];
  batches.save(uid,first,review);
  const prior=activity.delivery().items.find(e=>e.action==="batch_exam");assert.equal(prior.batchCounts.uncertain,1);
  const correction={action:"confirm",requestId:id()};
  first.items[2]={...first.items[2],status:"wrong",confirmed:true}; first.items[1].corrected=true;
  batches.save(uid,first,correction);
  const bid2=id(),pid2=photo(store,"b");batches.create("b",bid2,{kind:"homework",title:"private homework",pages:[{pictureId:pid2}]});
  const daily=activity.daily(date(Date.now()));assert.deepEqual(daily.mastery,{familiar:1,unfamiliar:1});assert.equal(daily.reviewCount,1);
  const exam={materials:1,actions:2,pages:1,items:3,correct:1,wrong:2,uncertain:0,suggestion:0,dismissed:0,corrected:1,confirmed:1};
  assert.deepEqual(daily.batches.exam,exam);assert.equal(daily.batches.homework.materials,1);assert.equal(daily.batches.homework.items,0);
  const mine=daily.accounts.find(a=>a.accountRef===prior.accountRef);assert.deepEqual(mine.mastery,daily.mastery);assert.equal(mine.reviewCount,1);
  assert.deepEqual(mine.batches.exam,exam);assert.equal(mine.batches.homework.materials,0);
  const deliveries=activity.delivery().items.filter(e=>e.action==="batch_exam");assert.equal(deliveries[0].batchCounts.uncertain,1);
  assert.equal(deliveries[1].batchCounts.wrong,2);assert.ok(!JSON.stringify(daily).includes("private"));
});

test("solve to daily report through the real learning queue with synthetic model responses",async t=>{
  const {activity,store,storage}=fixture(t),uid="a",rid=id(),eid=id(),env={HUIHUI_OPEN_PROVIDER:"openai", OPENAI_API_KEY:"synthetic"};
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate',?)",date(Date.now()));
  const item={id:rid,question:"合成练习：8 加 5 等于多少？",created:Date.now(),known:false,events:[{id:eid,mode:"solve",created:Date.now()}]};
  store.put(uid,rid,item);
  const labels={subject:"数学",stage:"不确定",grade:"",track:"常规",topics:["方程"],stageBasis:"undetermined",stageQuote:"",plausibleStages:["小学"],studyNote:"合成标签"};
  const {responseBody,decisionBody}=await import("./learning-fixtures.mjs");
  t.mock.method(globalThis,"fetch",async (url,req)=>{
    if (url.endsWith("decisions")) return Response.json(decisionBody("question"));
    const used=JSON.parse(req.body);
    return Response.json(responseBody(used.text?.format?.schema?.properties?.subject ? JSON.stringify(labels) : "8 + 5 = 13。"));
  });
  const learning=new Learning({storage},env,store),input={recordId:rid,eventId:eid,mode:"solve",question:item.question,history:[],message:""};
  assert.equal((await learning.start(uid,input,true)).status,202);
  assert.equal((await learning.start(uid,input,true)).status,202);
  assert.equal(activity.list().items[0].status,"pending");
  const reboot=new Learning({storage},env,store);await reboot.alarm();
  const answer=await reboot.status(uid,rid,eid,null);assert.equal(answer.reply.answer,"8 + 5 = 13。");
  reboot.metrics.feedback(uid,{recordId:rid,eventId:eid,signal:"answer_visible"});
  const feed=activity.delivery().items;assert.equal(feed.length,1);assert.equal(feed[0].status,"success");
  assert.ok(!JSON.stringify(feed).includes("合成练习"));assert.equal(activity.detail(feed[0].ref,"operator").answer,answer.reply.answer);
  const d=activity.daily(date(feed[0].acceptedAt));assert.equal(d.counts.solve,1);assert.equal(d.statuses.success,1);assert.equal(d.answerVisible,1);
});

test("batch goal follows the review generation, verified homework, full exam and foreground receipts",t=>{
  const {store,activity}=fixture(t), b=new Batches(store), start=Date.now();
  let now=start;
  t.mock.method(Date,"now",()=>now);
  const bid=id(), exam=id(), page={pictureId:photo(store,"a")};
  const create=(id,kind)=>b.create("a",id,{kind,title:"",pages:[page]});
  create(bid,"homework");create(exam,"exam");
  const homework=b.require("a",bid),paper=b.require("a",exam);
  const homeRef=activity.list({action:"batch_homework"}).items[0].ref;
  const examRef=activity.list({action:"batch_exam"}).items[0].ref;
  const experience=ref=>activity.detail(ref,"operator").batchExperience;
  const uploaded={batchId:bid,startedAt:start,signal:"batch_uploaded",elapsedMs:700};
  activity.reviewFeedback("a",uploaded);
  activity.reviewFeedback("a",{...uploaded,elapsedMs:900});
  assert.equal(experience(homeRef).uploadMs,700);
  now+=59000;
  homework._job.verifiedItems=[{page:1,number:"1",status:"correct",provisional:true}];
  b.save("a",homework);
  assert.equal(experience(homeRef).available,null);
  assert.equal(activity.incidentSignals(now).items.length,0);
  now+=2000;
  assert.deepEqual(activity.incidentSignals(now).items.map(s=>[s.ref,s.goal,s.goalEnded]),[[homeRef,"first",0]]);
  assert.equal(activity.daily(date(now)).longWait,1);
  const seen={batchId:bid,startedAt:start,signal:"batch_result_visible",mode:"continuous",elapsedMs:62000,deliveryLagMs:0};
  activity.reviewFeedback("a",seen);
  assert.equal(experience(homeRef).seen,null);
  delete homework._job.verifiedItems[0].provisional;
  b.save("a",homework);
  assert.equal(experience(homeRef).available,now);
  activity.reviewFeedback("b",seen);activity.reviewFeedback("a",{...seen,startedAt:start+1});
  assert.equal(experience(homeRef).seen,null);
  activity.reviewFeedback("a",seen);
  now+=1000;
  activity.reviewFeedback("a",{...seen,mode:"returned",elapsedMs:null});
  assert.equal(experience(homeRef).clientMs,62000);
  assert.equal(experience(homeRef).mode,"continuous");
  assert.equal(activity.incidentSignals(now).items[0].goalEnded,1);
  now+=240000;
  assert.deepEqual(activity.incidentSignals(now).items.map(s=>s.goal),["first","report"]);
  const job=paper._job;
  paper.status="ready";delete paper._job;paper.reviewTiming={startedAt:start,completedAt:now};
  b.save("a",paper,job);
  activity.reviewFeedback("a",{...seen,batchId:exam,mode:"returned",elapsedMs:null});
  assert.equal(experience(examRef).available,now);
  assert.equal(experience(examRef).clientMs,null);
  now+=1000;
  b.action("a",exam,{action:"append",requestId:id(),pages:[{pictureId:photo(store,"a")}]});
  const fresh=activity.list({action:"batch_exam"}).items[0].ref;
  activity.reviewFeedback("a",{...uploaded,batchId:exam});
  assert.equal(experience(fresh).seen,null);
  assert.equal(experience(fresh).uploadMs,null);
  assert.throws(()=>activity.reviewFeedback("a",{...seen,elapsedMs:-1}),/回执/);
});
