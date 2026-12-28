import { readFileSync } from "node:fs";
import { questionBody } from "../../web/question-body.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Batches } from "../src/batches.js";
import { checksMatch,reviewGroups,readPagePlan,previousPagePlan } from "../src/batch-plan.js";
import { NotebookStore } from "../src/notebook.js";
import { Learning } from "../src/learning.js";
import { makeSqlStorage } from "./sql-storage.mjs";
import { responseBody } from "./learning-fixtures.mjs";

function fixture(t) {
  const storage=makeSqlStorage();
  t.after(()=>storage.close());
  const store=new NotebookStore(storage);
  for(const uid of ["a","b"]) store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",uid,uid,uid);
  const batches=new Batches(store);
  const id=randomUUID();
  function photo(uid="a") {
    const pictureId=randomUUID();
    store.putPicture(uid,pictureId,new Uint8Array([255,216,255,1]));
    return {pictureId};
  }
  const input={kind:"exam",title:"",pages:[photo()]};
  return {storage,store,batches,id,photo,input, act:(action,detail={})=>({action,requestId:randomUUID(),...detail})};
}
function legacyReview(batches,id) {
  const b=batches.get("a",id);delete b._job.planVersion;batches.save("a",b);
}
function row(number,status,page=1) {
  return {number:String(number),status,page,inkPage:page,question:"请说明第 "+number+" 道推理题的结论",studentAnswer:"3",feedback:"请核对十位。",box:[0.1,0.2,0.3,0.4]};
}
function scriptedModel(t,responses) {
  const calls=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    assert.equal(url,"https://api.openai.com/v1/responses");
    const req=JSON.parse(init.body);
    assert.equal(req.service_tier,"default");
    assert.equal(req.model,"gpt-6.3-astra");assert.equal(req.reasoning.effort,"xhigh");assert.equal(req.store,false);
    const content=req.input[0].content;assert.ok(content.slice(1).every(v=>v.detail==="high" && v.image_url.startsWith("data:image/jpeg;base64,")));
    calls.push({material:JSON.parse(content[0].text),images:content.length-1,stream:req.stream,requestKey:init.headers["Idempotency-Key"]});
    const next=responses.shift();
    assert.ok(next);
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(responseBody(JSON.stringify(envelope(calls.at(-1).material,next))));
  });
  return calls;
}
const env={HUIHUI_OPEN_PROVIDER:"openai", OPENAI_API_KEY:"synthetic"};
function streamFixture() {
  let controller;
  const body=new ReadableStream({start(c){ controller=c; }});
  const event=data=>controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify(data)+"\n\n"));
  event({type:"response.output_item.added",item:{id:"answer",type:"message",role:"assistant"}});
  return {response:new Response(body,{headers:{"Content-Type":"text/event-stream"}}),
    delta:(delta,item_id="answer")=>event({type:"response.output_text.delta",item_id,delta}),
    finish:raw=>{event({type:"response.completed",response:responseBody(JSON.stringify(raw))});controller.close();},
    interrupt:()=>controller.close()};
}
const pause=()=>new Promise(resolve=>setImmediate(resolve));
for(const kind of ["exam","homework"]) test(kind+" streams only completed assessable unique rows, resumes without inflation, then publishes atomically",async t=>{
  const {id,store,storage,batches,input}=fixture(t);
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  input.kind=kind;
  const first=streamFixture(),second=streamFixture();
  const secret={...row(1,"wrong"),feedback:'普通文字 ] } "items": [ {"number":"伪题号"}'};
  const unsure=row(2,"uncertain"),valid=row(3,"suggestion");
  const calls=scriptedModel(t,[first.response,second.response]);
  const start=now;
  assert.equal(batches.create("a",id,input).progress.startedAt,start);
  const work=batches.process("a",id,env,now+60000);
  const reopened=new Batches(new NotebookStore(storage));
  const detail=()=>reopened.detail("a",id);
  const check=count=>{
    assert.equal(detail().progress.reviewedCount,count);assert.deepEqual(reopened.list("a")[0].progress,detail().progress);
    assert.deepEqual(detail().items,[]);assert.equal(detail().wrongCount,0);assert.equal(store.list("a").length,0);
    if (kind==="exam") assert.equal(detail().progress.verifiedItems,undefined);
  };
  const encoded=JSON.stringify(secret);
  first.delta('{"title":"a } \\\"items\\\"","items":[');
  first.delta(encoded,"reasoning");
  first.delta(encoded.slice(0,-1));await pause();check(0);
  now+=1500;
  first.delta(encoded.slice(-1));await pause();check(1);
  if (kind==="homework") assert.deepEqual(detail().progress.verifiedItems,[{page:1,number:"1",status:"wrong",provisional:true}]);
  const firstAt=now;
  first.delta(","+JSON.stringify(unsure)+","+encoded+","+JSON.stringify({...valid,page:12})+","+JSON.stringify({...valid,box:null}));
  await pause();check(1);
  if (kind==="homework") assert.deepEqual(detail().progress.verifiedItems.map(i=>i.status),["wrong","uncertain"]);
  first.interrupt();await work;
  check(kind==="homework"?0:1);assert.equal(detail().progress.retrying,true);
  if (kind==="homework") assert.equal(detail().progress.readCount,1);
  if (kind==="homework") assert.deepEqual(detail().progress.verifiedItems,[]);
  now=batches.nextTime();
  const retried=reopened.process("a",id,env,now+60000);
  second.delta('{"items":['+JSON.stringify(secret));await pause();check(1);
  second.delta(","+JSON.stringify(valid));await pause();check(2);
  now+=2000;
  second.finish({title:"已核对",items:[secret,valid],pageChecks:[{page:1,numbers:["1","3"],complete:true,jumpVerified:true}]});await retried;
  assert.equal(detail().status,"ready");assert.equal(detail().items.length,2);assert.equal(store.list("a").length,1);
  const timing={startedAt:start,firstReviewedAt:firstAt,completedAt:now};
  assert.deepEqual(detail().reviewTiming,timing);assert.deepEqual(reopened.list("a")[0].reviewTiming,timing);
  assert.equal(calls[0].requestKey,calls[1].requestKey);assert.ok(calls.every(c=>c.stream));
});
test("multi-page batches retain all evidence and import only confirmed wrong items once on resume",async t=>{
  const {storage,store,id,batches,photo,input,act}=fixture(t);
  input.pages.push(...Array.from({length:4},()=>photo()));
  const wrong={...row(1,"wrong"),inkPage:5},unknown={...row("２","uncertain",2),
    sourcePages:[3,2,1,2],question:"  材料一（见第1页）\n（２）照原式选：A. 3/9　B. 1/3\n "};
  const calls=scriptedModel(t,[[wrong,unknown],[row(3,"suggestion",5)],
    [{...row(2,"wrong",2),sourcePages:[2],inkPage:6,question:"简化后的说法"}]]);
  assert.throws(()=>batches.create("b",id,input),{status:400});
  batches.create("a",id,input);legacyReview(batches,id);
  assert.equal(batches.create("a",id,input).id,id);
  assert.throws(()=>batches.create("a",id,{...input,kind:"homework"}),{status:409});
  assert.throws(()=>batches.detail("b",id),{status:404});
  assert.throws(()=>store.removePicture("a",input.pages[0].pictureId));
  const run=api=>api.process("a",id,env,Date.now()+30000);
  await run(batches);
  const partial=batches.detail("a",id);
  assert.equal(partial.status,"queued");assert.equal(partial.pagesCompleted,4);assert.equal(partial.wrongCount,0);
  assert.equal(partial.progress.reviewedCount,1);assert.equal(partial.progress.fromPage,5);
  assert.ok(partial.progress.startedAt>0);assert.ok(partial.progress.firstReviewedAt>=partial.progress.startedAt);
  assert.deepEqual(batches.list("a")[0].progress,partial.progress);
  assert.deepEqual(partial.items,[]);assert.equal(store.list("a").length,0);
  const reopened=new Batches(new NotebookStore(storage));
  await run(reopened);
  let result=reopened.detail("a",id);
  assert.equal(result.pagesCompleted,5);assert.equal(result.status,"ready");
  assert.deepEqual(calls.slice(0,2).map(c=>[c.images,c.material.targetPages]),[[5,[1,4]],[5,[5,5]]]);
  assert.equal(store.list("a").length,1);assert.equal(store.list("a")[0].notebookKind,"question");
  const imported=store.list("a")[0];
  assert.deepEqual(imported.imageIds,[input.pages[0].pictureId,input.pages[4].pictureId]);
  assert.deepEqual(result.items[0].box,wrong.box);assert.equal(result.items[0].inkPage,5);
  assert.deepEqual(result.reviewTiming,{startedAt:partial.progress.startedAt,firstReviewedAt:partial.progress.firstReviewedAt,completedAt:result.reviewTiming.completedAt});
  assert.ok(result.reviewTiming.completedAt>=result.reviewTiming.firstReviewedAt);
  assert.equal(imported.batchSource.number,"1");
  store.put("a",imported.id,{...imported,batchSource:{...imported.batchSource,title:"伪造标题"}});
  assert.equal(store.get("a",imported.id).batchSource.title,"合成数学月考");
  const forged={...imported,id:randomUUID()};
  delete forged.imageIds;
  store.put("b",forged.id,forged);
  assert.equal(store.get("b",forged.id).batchSource,undefined);
  assert.ok(!JSON.stringify(result).includes("_job"));
  assert.equal(reopened.list("a")[0].wrongCount,1);assert.deepEqual(reopened.list("b"),[]);
  const item=result.items.find(i=>i.number==="２");
  assert.deepEqual(item.sourcePages,[1,2,3]);
  const supplemental=photo();
  const confirm=act("confirm",{itemId:item.id,text:"原答案是 3",...supplemental});
  const expected={action:"confirm",fromPage:2,toPage:2,itemNumber:"２",retrying:false,queuePosition:1};
  assert.deepEqual(reopened.action("a",id,confirm).progress,expected);
  assert.deepEqual(reopened.list("a")[0].progress,expected);
  assert.ok(!JSON.stringify(reopened.list("a")).includes(confirm.text));
  reopened.action("a",id,confirm);await run(reopened);
  result=reopened.action("a",id,confirm);
  assert.equal(result.wrongCount,2);assert.equal(store.list("a").length,2);
  assert.equal(result.progress,null);assert.equal(reopened.list("a")[0].progress,null);
  const confirmed=result.items.find(i=>i.id===item.id);
  assert.equal(confirmed.inkPage,item.inkPage);
  assert.deepEqual(calls[2].material.selected.sourcePages,[1,2,3]);
  assert.equal(confirmed.question,unknown.question);assert.equal(confirmed.number,"２");
  assert.deepEqual(confirmed.sourcePages,[1,2,3]);
  const saved=store.get("a",confirmed.recordId);
  assert.equal(saved.question,unknown.question);assert.equal(saved.batchSource.pictureId,input.pages[1].pictureId);
  assert.deepEqual(saved.batchSource.sourcePages,[1,2,3]);
  assert.deepEqual(saved.imageIds,[input.pages[1].pictureId,input.pages[0].pictureId,input.pages[2].pictureId,supplemental.pictureId]);
  assert.throws(()=>reopened.action("a",id,{...confirm,text:"改了"}),{status:409});
  const first=result.items[0], rid=first.recordId;
  reopened.action("a",id,act("dismiss",{itemId:first.id}));
  assert.equal(store.kind("a",rid),null);assert.ok(store.trash("a").some(r=>r.id===rid));
  assert.ok(store.picture("a",input.pages[0].pictureId));
});
test("0.6.1 SQLite upgrade creates both batch tables and repairs a missing picture lookup index",t=>{
  const {store,storage}=fixture(t);
  store.sql.exec("DROP TABLE study_batch_pictures");
  store.sql.exec("DROP TABLE study_batches");
  let upgraded=new NotebookStore(storage);
  const exists=(type,name)=>upgraded.one("SELECT name FROM sqlite_master WHERE type=? AND name=?",type,name)?.name;
  for(const name of ["study_batches","study_batch_pictures"]) assert.equal(exists("table",name),name);
  assert.equal(exists("index","batch_picture_refs"),"batch_picture_refs");
  upgraded.sql.exec("DROP INDEX batch_picture_refs");
  upgraded=new NotebookStore(storage);
  assert.equal(exists("index","batch_picture_refs"),"batch_picture_refs");
  assert.equal(upgraded.one("SELECT COUNT(*) AS n FROM accounts").n,2);
});
test("large published packets can be re-reviewed without duplicating their text or changing the old notebook mid-run",async t=>{
  const {id,batches,input,photo,store,act}=fixture(t);
  input.pages.push(...Array.from({length:3},()=>photo()));
  const long="明".repeat(6500);
  const questions=Array.from({length:36},(_,i)=>({...row(i+1,i===0?"wrong":"correct"),feedback:long}));
  scriptedModel(t,[questions,questions.map((r,i)=>i===0?{...r,status:"correct"}:r),[]]);
  batches.create("a",id,input);legacyReview(batches,id);
  const run=()=>batches.process("a",id,env,Date.now()+60000);
  await run();
  const native=store.list("a")[0];
  const appended=batches.action("a",id,act("append",{pages:[photo()]}));
  legacyReview(batches,id);
  assert.equal(appended.progress.reviewedCount,0);assert.deepEqual(appended.items,[]);
  assert.equal(appended.reviewTiming,undefined);
  await run();
  assert.equal(store.kind("a",native.id),"question");
  const mid=batches.detail("a",id);
  assert.equal(mid.status,"queued");assert.equal(mid.progress.reviewedCount,36);
  const bytes=Buffer.byteLength(JSON.stringify(batches.get("a",id)));
  assert.ok(bytes>700000 && bytes<750000);
  await run();
  assert.equal(batches.detail("a",id).status,"ready");assert.equal(store.list("a").length,1);
  assert.equal(store.get("a",native.id).batchSource.excluded,true);
  assert.equal(batches.detail("a",id).items[0].recordId,native.id);
  assert.deepEqual(store.trash("a"),[]);
});
test("legacy group checkpoints resume from their actual completed items, and old reports retain their original fields",async t=>{
  const {id,batches,input,photo}=fixture(t);
  input.pages.push(...Array.from({length:4},()=>photo()));
  batches.create("a",id,input);
  const old=batches.get("a",id);
  Object.assign(old,{items:[{id:randomUUID(),...row(1,"correct")},{id:randomUUID(),...row(2,"uncertain")}],
    pagesCompleted:4,_job:{action:"review",attempts:0,due:0,cursor:4}});
  batches.save("a",old);
  const before=batches.detail("a",id);
  assert.equal(before.progress.reviewedCount,1);assert.deepEqual(batches.list("a")[0].progress,before.progress);
  assert.deepEqual(before.items,[]);
  scriptedModel(t,[[row(3,"correct",5)]]);
  await batches.process("a",id,env,Date.now()+60000);
  assert.equal(batches.detail("a",id).items.length,3);
  const done=batches.get("a",id);delete done.reviewTiming;batches.save("a",done);
  assert.equal(batches.detail("a",id).progress,null);assert.equal(batches.list("a")[0].reviewTiming,undefined);
});
test("frozen batches stay queued and a replacement alarm resumes interrupted work without waiting for a stale lease",async t=>{
  const {storage,store,id,batches,input}=fixture(t);
  batches.create("a",id,input);
  const stale=batches.get("a",id);stale.status="processing";
  Object.assign(stale._job,{token:"retired",attempts:1,due:Date.now()+600000});
  batches.save("a",stale);
  const calls=scriptedModel(t,[[row(1,"correct")]]);
  const learning=new Learning({storage},env,store,"test",batches);
  await learning.schedule();await learning.alarm();
  assert.equal(calls.length,0);assert.equal(await storage.getAlarm(),null);
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-12-03')");
  await learning.schedule();assert.ok(await storage.getAlarm()<=Date.now());await learning.alarm();
  assert.equal(calls.length,1);assert.equal(batches.detail("a",id).status,"ready");
});
test("correction evidence is private, feedback stays with its original record and leaves mastery untouched",async t=>{
  const {store,id,batches,photo,input,act}=fixture(t);
  input.kind="homework";
  const original={...row(1,"wrong"),sourcePages:[1]};
  scriptedModel(t,[[original],[{...row(1,"correct"),question:"订正照片中的新算式",inkPage:2,sourcePages:[1]}]]);
  batches.create("a",id,input);
  const run=()=>batches.process("a",id,env,Date.now()+30000);
  await run();
  const item=batches.detail("a",id).items[0];
  const correction=photo();
  assert.throws(()=>batches.action("a",id,act("correct",{itemId:item.id,...photo("b")})),{status:400});
  const command=act("correct",{itemId:item.id,...correction});
  assert.deepEqual(batches.action("a",id,command).progress,{action:"correct",fromPage:1,toPage:1,itemNumber:"1",retrying:false,queuePosition:1});
  await run();
  const checked=batches.action("a",id,command).items[0];
  assert.equal(checked.recordId,item.recordId);assert.equal(checked.corrected,true);assert.equal(checked.status,"wrong");
  assert.equal(checked.corrections[0].pictureId,correction.pictureId);
  assert.equal(checked.question,original.question);assert.deepEqual(checked.sourcePages,[1]);assert.equal(checked.inkPage,1);
  const native=store.get("a",item.recordId);
  assert.equal(native.question,original.question);assert.equal(native.batchSource.pictureId,input.pages[0].pictureId);
  assert.equal(native.batchSource.corrected,true);assert.ok(!native.batchSource.excluded);
  assert.equal(native.known,false);assert.equal(store.list("a").length,1);
});
test("rechecking the original submission preserves its conversation, corrections and verdict history without marking mastery",async t=>{
  const {store,id,batches,photo,input,act}=fixture(t);
  input.pages.push(photo());
  const wrong={...row(1,"wrong"),sourcePages:[1]},other={...row(2,"correct",2),sourcePages:[2]};
  const correct={...wrong,status:"correct",studentAnswer:"13",question:"不能用来改写的题目",feedback:"原作答正确。"};
  const calls=scriptedModel(t,[[wrong,other],[correct],[{...correct,inkPage:3}],[wrong]]);
  batches.create("a",id,input);legacyReview(batches,id);
  const run=()=>batches.process("a",id,env,Date.now()+30000);
  await run();
  const [first,second]=batches.detail("a",id).items;
  const record=store.get("a",first.recordId);
  record.events.push({id:randomUUID(),created:Date.now(),mode:"followup",message:"为什么？"});
  store.put("a",record.id,record);
  batches.action("a",id,act("correct",{itemId:first.id,text:"13"}));await run();
  const before=store.get("a",record.id);
  assert.equal(before.batchSource.corrected,true);
  const evidence={itemId:first.id,...photo(),text:"请看第一行。"};
  const command=act("recheck",evidence);
  assert.throws(()=>batches.action("a",id,act("recheck",{itemId:first.id,...photo("b")})),{status:400});
  const queued=batches.action("a",id,command);
  assert.equal(queued.progress.action,"recheck");assert.equal(queued.items[0].status,"wrong");
  assert.equal(batches.action("a",id,act("recheck",evidence)).status,"queued");
  assert.throws(()=>batches.action("a",id,{...command,text:"改写"}),{status:409});
  await run();
  assert.equal(calls.length,3);
  assert.deepEqual(calls[2].material.pageNumbers,[1,3]);assert.equal(calls[2].images,2);
  assert.equal(calls[2].material.selected.feedback,undefined);
  assert.equal(calls[2].material.clarification,evidence.text);
  const report=batches.action("a",id,command),checked=report.items[0];
  assert.equal(report.wrongCount,0);assert.deepEqual(report.items[1],second);
  assert.equal(checked.question,first.question);assert.equal(checked.status,"correct");
  assert.equal(checked.corrections[0].text,"13");assert.equal(checked.recordId,record.id);
  assert.equal(checked.rechecks[0].pictureId,evidence.pictureId);
  assert.equal(checked.rechecks[0].previous.feedback,wrong.feedback);
  assert.equal(checked.rechecks[0].previous.studentAnswer,wrong.studentAnswer);
  const saved=store.get("a",record.id);
  assert.equal(saved.batchSource.excluded,true);assert.equal(saved.known,false);
  assert.equal(saved.batchSource.currentStatus,"correct");
  assert.equal(saved.batchSource.currentAnswer,correct.studentAnswer);
  assert.equal(saved.batchSource.currentFeedback,correct.feedback);
  assert.deepEqual(saved.events,before.events);assert.deepEqual(saved.imageIds,before.imageIds);
  assert.deepEqual(store.trash("a"),[]);
  assert.equal(batches.action("a",id,act("recheck",evidence)).actionState,"already_updated");
  batches.action("a",id,act("recheck",{itemId:first.id,text:"重看原式。"}));await run();
  assert.deepEqual(calls[3].material.pageNumbers,[1,3]);
  assert.deepEqual(calls[3].material.supplementalPages,[{page:3,role:"priorRecheck"}]);
  assert.equal(store.get("a",record.id).batchSource.currentStatus,"wrong");
  assert.ok(!store.get("a",record.id).batchSource.excluded);assert.equal(store.list("a").length,1);
  assert.equal(batches.detail("a",id).items[0].rechecks.length,2);
});
test("a recheck carries confirmation and the latest prior evidence, never correction photos",async t=>{
  const {store,id,batches,photo,input,act}=fixture(t);
  const original={...row(1,"uncertain"),sourcePages:[1]},wrong={...original,status:"wrong"};
  const calls=scriptedModel(t,[[original],[wrong],[wrong],[wrong],[{...wrong,status:"suggestion",inkPage:4}]]);
  const run=()=>batches.process("a",id,env,Date.now()+30000);
  batches.create("a",id,input);await run();
  const itemId=batches.detail("a",id).items[0].id;
  for (const action of ["confirm","correct","recheck","recheck"]) {
    batches.action("a",id,act(action,{itemId,...photo()}));await run();
  }
  const item=batches.detail("a",id).items[0];
  assert.equal(item.inkPage,1);
  assert.equal(store.get("a",item.recordId).batchSource.currentStatus,"suggestion");
  assert.deepEqual(calls.at(-1).material.pageNumbers,[1,2,3,4]);
  assert.deepEqual(calls.at(-1).material.supplementalPages.map(row=>row.role),["confirmation","priorRecheck","current"]);
  assert.equal(calls.at(-1).images,4);
});
test("correct, uncertain and suggested items can be rechecked; deleted work stays in trash and a restored record honors the verdict",async t=>{
  const {store,id,batches,photo,input,act}=fixture(t);
  input.kind="homework";
  const items=[{...row(1,"correct"),question:"",sourcePages:[1]},row(2,"uncertain"),row(3,"suggestion")];
  const wrong={...row(1,"wrong"),sourcePages:[1]};
  scriptedModel(t,[items,[wrong],[row(2,"wrong")],[row(3,"wrong")],[row(1,"uncertain")],[row(1,"correct")]]);
  batches.create("a",id,input);
  const run=()=>batches.process("a",id,env,Date.now()+30000);
  await run();
  for (const item of batches.detail("a",id).items) {
    batches.action("a",id,act("recheck",{itemId:item.id}));await run();
  }
  const report=batches.detail("a",id),first=report.items[0],rid=first.recordId;
  assert.equal(report.wrongCount,3);assert.equal(store.get("a",rid).question,wrong.question);
  batches.action("a",id,act("recheck",{itemId:first.id,text:"查看原图"}));await run();
  const pending=batches.detail("a",id).items[0];
  assert.equal(pending.status,"wrong");assert.equal(pending.rechecks.at(-1).status,"uncertain");
  assert.ok(!store.get("a",rid).batchSource.excluded);
  batches.action("a",id,act("recheck",{itemId:first.id,...photo()}));
  store.remove("a",rid);await run();
  assert.equal(store.get("a",rid),null);assert.equal(store.trash("a")[0].id,rid);
  assert.equal(batches.detail("a",id).items[0].recordRemoved,true);
  store.restore("a",rid);
  assert.equal(store.get("a",rid).batchSource.excluded,true);
  assert.equal(batches.detail("a",id).items[0].recordRemoved,undefined);
});
test("a mismatched recheck never changes the target or another item",async t=>{
  const {store,id,batches,input,act}=fixture(t);
  scriptedModel(t,[[row(1,"wrong"),row(2,"correct")],[row(2,"correct")]]);
  batches.create("a",id,input);
  const run=()=>batches.process("a",id,env,Date.now()+30000);
  await run();
  const prior=batches.detail("a",id).items;
  batches.action("a",id,act("recheck",{itemId:prior[0].id}));await run();
  const after=batches.detail("a",id);
  assert.equal(after.status,"queued");assert.deepEqual(after.items,prior);
  assert.ok(!store.get("a",prior[0].recordId).batchSource.excluded);
});
test("appended answer sheets reconcile a wrong record in place without resurrecting dismissed items",async t=>{
  const {store,id,batches,photo,input,act}=fixture(t);
  const first={...row(1,"wrong"),question:"请保留分母，计算 2/6 + 1/6。",sourcePages:[1]},second=row(2,"wrong");
  const revised={...first,inkPage:2,feedback:"补充的作答步骤说明错误在第二行。",question:"计算 1/3 + 1/6。",sourcePages:[1,2]};
  const calls=scriptedModel(t,[[first,second],[revised,second],[]]);
  batches.create("a",id,input);
  const run=()=>batches.process("a",id,env,Date.now()+30000);
  await run();
  const [original,dismissed]=batches.detail("a",id).items;
  const native=store.get("a",original.recordId);
  native.known=true;native.knownUpdated=Date.now();native.events.push({id:randomUUID(),created:Date.now(),mode:"followup",message:"为什么？"});
  store.put("a",native.id,native);
  batches.action("a",id,act("dismiss",{itemId:dismissed.id}));
  const sheet=photo(),change=act("append",{pages:[sheet]});
  batches.action("a",id,change);batches.action("a",id,change);
  await run();
  const after=store.get("a",native.id);
  assert.deepEqual(calls[1].material.knownItems,[{number:first.number,page:1},{number:second.number,page:1}]);
  const updated=batches.detail("a",id).items[0];
  assert.equal(updated.recordId,native.id);
  assert.equal(updated.question,first.question);assert.equal(after.question,first.question);
  assert.deepEqual(updated.sourcePages,[1]);assert.deepEqual(after.batchSource,native.batchSource);
  assert.equal(after.known,true);assert.equal(after.events.length,2);
  assert.ok(after.events[0].reply.answer.includes(revised.feedback));
  assert.deepEqual(after.imageIds,[input.pages[0].pictureId,sheet.pictureId]);
  assert.equal(store.list("a").length,1);assert.equal(batches.detail("a",id).items[1].status,"dismissed");
});
test("the shared alarm runs queued batch jobs and recovers a transient model error at its persisted due time",async t=>{
  const {storage,store,id,batches,input}=fixture(t);
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-12-03')");
  const calls=scriptedModel(t,[new Response("{}",{status:503}),[row(1,"correct")]]);
  batches.create("a",id,input);
  const learning=new Learning({storage},env,store,"test",batches);
  await learning.schedule();assert.ok(await storage.getAlarm());
  await learning.alarm();
  assert.equal(batches.detail("a",id).status,"queued");assert.equal(calls.length,1);
  assert.ok(await storage.getAlarm()>Date.now());
  const b=batches.get("a",id);b._job.due=0;batches.save("a",b);
  await learning.alarm();
  assert.equal(calls.length,2);assert.equal(batches.detail("a",id).status,"ready");assert.equal(await storage.getAlarm(),null);
});

test("original page packets remain available beyond the notebook attachment limit",async t=>{
  const {store,batches,id,input,photo}=fixture(t);
  input.pages.push(...Array.from({length:11},()=>photo()));
  const sourcePages=Array.from({length:11},(_,i)=>i+1);
  scriptedModel(t,[[{...row("第三题","wrong",4),sourcePages,inkPage:12}],[],[]]);
  batches.create("a",id,input);legacyReview(batches,id);
  for (let group=0;group<3;group++) await batches.process("a",id,env,Date.now()+60000);
  const [record]=store.list("a");
  assert.deepEqual(record.batchSource.sourcePages,sourcePages);
  assert.equal(record.batchSource.pictureId,input.pages[3].pictureId);
  assert.deepEqual(record.imageIds,[4,1,2,3,5,6,7,8].map(p=>input.pages[p-1].pictureId));
  assert.deepEqual(batches.detail("a",record.batchSource.id).pages,input.pages);
  assert.throws(()=>batches.detail("b",record.batchSource.id),{status:404});
});

test("source labels stay out of batch and notebook stems, preserving the photographed exercise",async t=>{
  const cases=JSON.parse(readFileSync(new URL("../../tests/fixtures/question-bodies.json",import.meta.url),"utf8"));
  for (const [raw,number,expected] of cases) {
    assert.equal(questionBody(raw,number),expected,raw);
    assert.equal(questionBody(expected,number),expected,raw);
  }
  const {store,batches,id,input}=fixture(t);
  scriptedModel(t,[[{...row("4（1）","wrong"),question:"4.★★★ 计算：(1) 6/12 ÷ 2"}]]);
  batches.create("a",id,input);
  await batches.process("a",id,env,Date.now()+60000);
  const item=batches.detail("a",id).items[0], record=store.get("a",item.recordId);
  assert.equal(item.question,"计算：6/12 ÷ 2");
  assert.equal(record.question,item.question);
  assert.equal(item.number,"4（1）");
  assert.equal(record.batchSource.number,item.number);
  assert.equal(record.batchSource.pictureId,input.pages[0].pictureId);

  const rid=randomUUID();
  store.startQuestion("a",rid,"8.★★★ 计算 3*4。",[]);
  const again=store.startQuestion("a",rid,"8.★★★ 计算 3*4。",[]);
  assert.equal(again.id,rid);
  assert.equal(again.question,"计算 3*4。");
  store.put("a",rid,{...again,recognizedQuestion:"13. 若 x=3，计算 x*x。"});
  assert.equal(store.get("a",rid).recognizedQuestion,"若 x=3，计算 x*x。");
});

test("reliable verdicts retain original photos when transcription is blank or exceeds the code point budget",async t=>{
  const {store,batches,id,input}=fixture(t);
  const exact="𝑥".repeat(8000);
  scriptedModel(t,[[{...row(1,"wrong"),question:"  "},{...row(2,"wrong"),question:exact+"＋"},{...row(3,"wrong"),question:exact}].map(item=>({...item,sourcePages:[1]}))]);
  batches.create("a",id,input);await batches.process("a",id,env,Date.now()+60000);
  const items=batches.detail("a",id).items;
  assert.equal(items.length,3);
  for (const [i,question] of ["题面文字无法辨认，请查看原图。","题面较长，请查看原图。",exact].entries()) {
    const item=items[i],record=store.get("a",item.recordId);
    assert.equal(item.question,question);assert.equal(record.question,question);
    assert.equal(item.status,"wrong");assert.equal(record.batchSource.pictureId,input.pages[0].pictureId);
    assert.equal(item.transcriptionStatus,i<2?"image_only":undefined);
    assert.equal(record.batchSource.transcriptionStatus,item.transcriptionStatus);
  }
});

test("re-review enriches old summaries with a verified image pointer and keeps their original provenance",async t=>{
  const {store,batches,id,input,act,photo}=fixture(t);
  const old=row(1,"wrong");
  scriptedModel(t,[[old],[{...old,question:"后来识别到的题文",sourcePages:[1,2],inkPage:2}],[]]);
  const run=()=>batches.process("a",id,env,Date.now()+60000);
  batches.create("a",id,input);await run();
  const saved=store.list("a")[0];delete saved.batchSource.pictureId;
  saved.question="旧版本已保存的题干";
  store.updateBody("a",saved);
  batches.action("a",id,act("append",{pages:[photo()]}));await run();
  const item=batches.detail("a",id).items[0],record=store.get("a",item.recordId);
  assert.equal(item.question,old.question);assert.equal(record.question,saved.question);
  assert.equal(item.sourcePages,undefined);assert.equal(record.batchSource.sourcePages,undefined);
  assert.equal(record.batchSource.pictureId,input.pages[0].pictureId);
});

test("the extra clarification photo cannot be presented as a page of the original question",async t=>{
  const {store,batches,id,input,act,photo}=fixture(t);
  const ambiguous={...row(1,"uncertain"),sourcePages:[1]};
  scriptedModel(t,[[ambiguous],[{...ambiguous,status:"wrong",sourcePages:[1,2],inkPage:2}]]);
  const run=()=>batches.process("a",id,env,Date.now()+60000);
  batches.create("a",id,input);await run();
  const item=batches.detail("a",id).items[0];
  batches.action("a",id,act("confirm",{itemId:item.id,...photo()}));await run();
  const after=batches.detail("a",id);
  assert.equal(after.progress.retrying,true);assert.equal(after.items[0].status,"uncertain");
  assert.deepEqual(after.items[0].sourcePages,[1]);assert.deepEqual(store.list("a"),[]);
});

test("transient provider outages survive isolate replacements, respect Retry-After and complete without duplicate records",async t=>{
  const {id,store,storage,batches,input}=fixture(t);
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  const calls=scriptedModel(t,[
    new Response(null,{status:429,headers:{"Retry-After":"240"}}),
    new TypeError("synthetic connection reset"),
    new DOMException("synthetic timeout","TimeoutError"),
    new Response(null,{status:524}),[row(1,"wrong")]
  ]);
  assert.deepEqual(batches.create("a",id,input).progress,{action:"review",fromPage:1,toPage:1,retrying:false,queuePosition:1,startedAt:now,firstReviewedAt:null,reviewedCount:0});
  for (const [n,delay] of [240000,15000,60000,180000].entries()) {
    const resumed=new Batches(new NotebookStore(storage));
    await resumed.process("a",id,env,now+60000);
    const detail=resumed.detail("a",id);
    assert.equal(detail.status,"queued");assert.equal(detail.error,undefined);assert.equal(detail.progress.retrying,true);
    assert.deepEqual(resumed.list("a")[0].progress,detail.progress);
    assert.equal(resumed.nextTime(),now+delay);assert.equal(resumed.next(),null);
    await resumed.process("a",id,env,now+60000);assert.equal(calls.length,n+1);
    now+=delay;
  }
  await batches.process("a",id,env,now+60000);await batches.process("a",id,env,now+60000);
  assert.equal(batches.detail("a",id).progress,null);
  assert.equal(calls.length,5);assert.equal(new Set(calls.map(c=>c.requestKey)).size,1);
  assert.equal(store.list("a").length,1);assert.equal(batches.nextTime(),null);
});

test("unavailable administrator resources stop safely; manual retry has a fresh budget and upstream key",async t=>{
  const {id,batches,input,act}=fixture(t);
  const blocked=code=>Response.json({error:{code,message:"private upstream details"}},{status:code==="invalid_api_key"?401:429});
  const calls=scriptedModel(t,[blocked("invalid_api_key"),blocked("insufficient_quota"),[row(1,"correct")]]);
  batches.create("a",id,input);
  for (let i=0;i<2;i++) {
    await batches.process("a",id,env,Date.now()+60000);
    const result=batches.detail("a",id);
    assert.equal(result.status,"failed");assert.equal(result.progress.reviewedCount,0);assert.ok(result.progress.stoppedAt>=result.progress.startedAt);
    assert.equal(result.issue,"service");assert.ok(result.error.includes("管理员"));assert.ok(!result.error.includes("upstream"));
    assert.equal(batches.next(),null);assert.equal(batches.nextTime(),null);
    const command=act("retry");
    batches.action("a",id,command);batches.action("a",id,command);
    assert.equal(batches.detail("a",id).progress.retrying,false);
  }
  await batches.process("a",id,env,Date.now()+60000);
  assert.equal(batches.detail("a",id).status,"ready");
  assert.equal(new Set(calls.map(c=>c.requestKey)).size,3);
});

test("invalid responses get new generation keys and transient errors have a finite recovery budget",async t=>{
  for(const mode of ["invalid","unavailable","too-long"]) await t.test(mode,async t=>{
    const {id,batches,input}=fixture(t);
    let now=Date.now();
    t.mock.method(Date,"now",()=>now);
    const count=mode==="invalid"?3:mode==="unavailable"?6:1;
    const responses=Array.from({length:count},()=>mode==="invalid"?[{}]:
      new Response(null,{status:503,headers:mode==="too-long"?{"Retry-After":"3601"}:{}}));
    const calls=scriptedModel(t,responses);
    batches.create("a",id,input);
    for(let i=0;i<count;i++) {
      await batches.process("a",id,env,now+60000);
      if(i<count-1) { assert.equal(batches.detail("a",id).status,"queued");now=batches.nextTime(); }
    }
    assert.equal(batches.detail("a",id).status,"failed");assert.equal(batches.list("a")[0].progress.stoppedAt,now);
    await batches.process("a",id,env,now+60000);
    assert.equal(calls.length,count);assert.equal(batches.nextTime(),null);
    assert.equal(new Set(calls.map(c=>c.requestKey)).size,mode==="invalid"?3:1);
  });
});

function envelope(m,items) {
  const result={title:"合成数学月考",items};
  if (m.targetStartPages) result.pageChecks=m.targetStartPages.map(page=>({page,numbers:items.filter(i=>i.page===page).map(i=>i.number)}));
  return result;
}
function packet(t,count=5) {
  const f=fixture(t);f.input.pages.push(...Array.from({length:count-1},()=>f.photo()));
  f.batches.create("a",f.id,f.input);
  return f;
}
function serveModel(t,handler) {
  const calls=[];
  const json=raw=>Response.json(responseBody(JSON.stringify(raw)));
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    assert.equal(url,"https://api.openai.com/v1/responses");
    const body=typeof init.body==="string"?JSON.parse(init.body):await new Response(init.body).json(),content=body.input[0].content;
    const m=JSON.parse(content[0].text);
    calls.push({m,key:init.headers["Idempotency-Key"],images:content.length-1,streamed:typeof init.body!=="string"});
    assert.equal(body.reasoning.effort,"xhigh");
    assert.equal(content.length-1,m.pageNumbers?.length??m.pages);
    const result=await handler(m);
    return result instanceof Response?result:json(result);
  });
  return calls;
}
test("unsupported delegated calculations request full grading and never enter student data",async t=>{
  const {batches,id,input,store}=fixture(t);
  let now=Date.now(),n=0;t.mock.method(Date,"now",()=>now);
  const sample={...row("1","calculate"),question:"试用指定方法证明几何关系。",feedback:"精确验算"};
  const calls=serveModel(t,m=>envelope(m,[n++===2 ? {...sample,status:"wrong",feedback:"所给条件不足以推出等角。"} : sample]));
  const run=()=>batches.process("a",id,env,now+300000);
  batches.create("a",id,input);
  for(let i=0;i<2;i++) {
    await run();
    assert.equal(batches.detail("a",id).status,"queued");assert.deepEqual(store.list("a"),[]);
    now=batches.nextTime();
  }
  await run();assert.equal(batches.detail("a",id).items[0].status,"wrong");
  assert.deepEqual(calls.map(c=>c.m.allowExactCalculation),[true,false,false]);
});
const oddGroup=m=>m.targetStartPages[0]===1;
function packetRows(m) {
  return (oddGroup(m) ?
    [{...row("1","wrong",1),sourcePages:[1,2],inkPage:5}, {...row("2","correct",3),sourcePages:[2,3],inkPage:5}] :
    [{...row("甲(1)","correct",2),sourcePages:[1,2,4],inkPage:5}, {...row("甲(2)","uncertain",2),sourcePages:[1,2,4],inkPage:5}]);
}
test("new packets immediately overlap the two original-image groups, preserve material and resume only the interrupted parity",async t=>{
  const {store,storage,batches,id}=packet(t);
  let now=Date.now(),once=true; t.mock.method(Date,"now",()=>now);
  const held=Promise.withResolvers();
  const calls=serveModel(t,async m=>{
    assert.equal(m.action,"review");assert.equal(m.targetPages,undefined);
    if (oddGroup(m) && once) {once=false;return new Response(null,{status:503,headers:{"Retry-After":"8"}});}
    if (!oddGroup(m)) await held.promise;
    return envelope(m,packetRows(m));
  });
  const run=api=>api.process("a",id,env,now+300000);
  const work=run(batches);await pause();
  assert.deepEqual(calls.map(c=>c.m.targetStartPages),[[1,3,5],[2,4]]);
  assert.ok(calls.every(c=>c.images===5 && JSON.stringify(c.m.pageNumbers)==="[1,2,3,4,5]"));
  held.resolve();await work;
  const partial=batches.detail("a",id);
  assert.equal(partial.status,"queued");assert.equal(partial.pagesCompleted,2);assert.equal(partial.progress.reviewedCount,1);
  assert.deepEqual(partial.items,[]);assert.deepEqual(batches.list("a")[0].progress,partial.progress);
  assert.equal(batches.nextTime(),now+8000);assert.deepEqual(store.list("a"),[]);now+=8000;
  const restored=new Batches(new NotebookStore(storage));restored.recoverInterrupted();await run(restored);
  const done=restored.detail("a",id);
  assert.equal(done.status,"ready");assert.deepEqual(done.items.map(q=>q.number),["1","甲(1)","甲(2)","2"]);
  assert.deepEqual(done.items[1].sourcePages,[1,2,4]);assert.equal(done.items[1].inkPage,5);
  assert.equal(calls.length,3);assert.equal(calls[0].key,calls[2].key);assert.equal(store.list("a").length,1);
});
test("missing pages, omitted rows and another group's rows cannot publish; corrected results retry only that parity",async t=>{
  const {store,batches,id}=packet(t);
  let now=Date.now(),index=0;t.mock.method(Date,"now",()=>now);
  const calls=serveModel(t,m=>{
    const value=envelope(m,packetRows(m));
    if (oddGroup(m)) {
      if (index===0) value.pageChecks.pop();
      if (index===1) value.items.pop();
      index++;
    }
    return value;
  });
  for(let i=0;i<2;i++) {
    await batches.process("a",id,env,now+300000);
    assert.equal(batches.detail("a",id).status,"queued");assert.deepEqual(store.list("a"),[]);
    now=batches.nextTime();
  }
  await batches.process("a",id,env,now+300000);
  assert.equal(batches.detail("a",id).status,"ready");assert.equal(store.list("a").length,1);
  assert.deepEqual(calls.filter(c=>oddGroup(c.m)).map(c=>c.m.allowExactCalculation),[true,false,false]);
  assert.equal(calls.filter(c=>!oddGroup(c.m)).length,1);
  const row={page:1,number:"1"};
  for (const [checked,rows] of [
    [[{page:1,numbers:["1"]},{page:1,numbers:[]}],[row]],
    [[{page:1,numbers:["1"]},{page:2,numbers:[]}],[row]],
    [[{page:1,numbers:["1","１"]},{page:3,numbers:[]}],[row]],
    [[{page:1,numbers:["1"]},{page:3,numbers:[]}],[{...row,page:2}]],
  ]) assert.equal(checksMatch(checked,rows,[1,3]),false);
});
test("a retired group cannot overwrite a replacement result and restored all-done checkpoints publish once",async t=>{
  const {store,storage,batches,id}=packet(t);
  let first=true;const held=Promise.withResolvers();
  const calls=serveModel(t,async m=>{
    if(oddGroup(m) && first) {first=false;await held.promise;}
    return envelope(m,packetRows(m));
  });
  const run=api=>api.process("a",id,env,Date.now()+300000);
  const old=run(batches);await pause();
  assert.equal(batches.detail("a",id).progress.reviewedCount,1);
  const restarted=new Batches(new NotebookStore(storage));restarted.recoverInterrupted();await run(restarted);
  const done=restarted.detail("a",id);
  assert.equal(done.status,"ready");assert.equal(store.list("a").length,1);
  held.resolve();await old;assert.deepEqual(batches.detail("a",id),done);
  const repeated=calls.filter(c=>oddGroup(c.m));assert.equal(repeated.length,2);assert.equal(repeated[0].key,repeated[1].key);
  const b=batches.get("a",id);
  b.status="processing";
  b._job={action:"review",planVersion:2,groups:[[1,3,5],[2,4]].map(targetStartPages=>({
    stage:"done",targetStartPages,pages:[1,2,3,4,5],reviewedCount:1,start:targetStartPages[0],end:targetStartPages.at(-1)})),
    due:Date.now()+20000,attempts:1,startedAt:b.reviewTiming.startedAt,committedCount:3,reviewedCount:3};
  batches.save("a",b);restarted.recoverInterrupted();await run(restarted);
  assert.equal(batches.detail("a",id).status,"ready");assert.equal(store.list("a").length,1);assert.equal(calls.length,3);
});
test("version-three two-page homework reads both originals once and verifies its two page inventories before publication",async t=>{
  const {batches,id,photo,input,store}=fixture(t);input.pages.push(photo());input.kind="homework";
  const calls=serveModel(t,m=>envelope(m,[
    {...row("1","calculate"),question:"1. 计算：0.1 + 0.2",studentAnswer:"0.3",feedback:"精确验算"},
    {...row("2","calculate",2),question:"计算：2 × 6",studentAnswer:"13",feedback:"精确验算"}]));
  batches.create("a",id,input);
  const legacy=batches.get("a",id);legacy._job.planVersion=3;batches.save("a",legacy);
  await batches.process("a",id,env,Date.now()+60000);
  assert.deepEqual(calls.map(c=>c.m.targetStartPages),[[1,2]]);assert.equal(calls[0].images,2);assert.ok(calls[0].m.allowExactCalculation);
  assert.deepEqual(batches.detail("a",id).items.map(i=>i.status),["correct","wrong"]);assert.equal(store.list("a").length,1);
});
test("twelve pages use twenty-four image inputs with no planning request; oversized packets bound peak image memory",async t=>{
  for (const [label,size,parallel] of [["small",4,true],["shared 11.3 MiB",990000,true],["twelve maximum-size JPEGs",1100000,true]]) await t.test(label,async t=>{
    const f=fixture(t), bytes=new Uint8Array(size);bytes.set([255,216,255,1]);
    f.input.pages=[];
    for (let i=0;i<12;i++) {
      const pid=randomUUID();f.store.putPicture("a",pid,bytes);f.input.pages.push({pictureId:pid});
    }
    f.batches.create("a",f.id,f.input);
    const held=Promise.withResolvers();
    const calls=serveModel(t,async m=>{if(oddGroup(m)) await held.promise;return envelope(m,[]);});
    const run=f.batches.process("a",f.id,env,Date.now()+300000);await pause();
    assert.equal(calls.length,parallel?2:1);held.resolve();await run;
    assert.ok(calls.every(call=>call.streamed));
    assert.deepEqual(calls.map(c=>c.images),[12,12]);
    assert.deepEqual(calls.map(c=>c.m.targetStartPages),[[1,3,5,7,9,11],[2,4,6,8,10,12]]);
    assert.equal(f.batches.detail("a",f.id).status,"ready");
  });
});
test("targeted correction reads only the original linked pages and a supplemental absolute page; historical items keep full context",async t=>{
  const {store,batches,id,input,act,photo}=packet(t);
  const calls=serveModel(t,m=>{
    if(m.action==="review") return envelope(m,packetRows(m));
    return envelope(m,[{...row("1","correct",1),sourcePages:[1],inkPage:m.hasExtraPicture?6:5}]);
  });
  const run=()=>batches.process("a",id,env,Date.now()+300000);
  await run();
  const wrong=batches.detail("a",id).items[0],supplement=photo();
  batches.action("a",id,act("correct",{itemId:wrong.id,...supplement}));await run();
  const m=calls.at(-1).m;
  assert.equal(m.action,"correct");assert.equal(m.allowExactCalculation,false);assert.deepEqual(m.pageNumbers,[1,2,5,6]);
  const item=batches.detail("a",id).items[0],native=store.get("a",item.recordId);
  assert.ok(item.corrected);assert.deepEqual(native.imageIds,[input.pages[0],input.pages[1],input.pages[4]].map(p=>p.pictureId));
  const prior=batches.get("a",id);delete prior.items[0].sourcePages;batches.save("a",prior);
  batches.action("a",id,act("correct",{itemId:item.id,text:"重新复核"}));await run();
  assert.deepEqual(calls.at(-1).m.pageNumbers,[1,2,3,4,5]);
});
test("re-review fills a compact correct item before collecting it and requires old numbers from their actual start pages",async t=>{
  const {batches,store,id,input,photo,act}=fixture(t);
  let now=Date.now(),stage=0;t.mock.method(Date,"now",()=>now);
  const original={...row("甲","correct"),question:"",sourcePages:[1]};
  const revised={...original,status:"wrong",question:"根据图中所示力的方向说明物体的受力。",sourcePages:[1,2],inkPage:2};
  const responses=[[original],[],[{...revised,question:""}],[revised]];
  const calls=serveModel(t,m=>envelope(m,m.targetStartPages && !oddGroup(m)?[]:responses[stage++]));
  const run=()=>batches.process("a",id,env,now+300000);
  batches.create("a",id,input);await run();
  const originalItem=batches.detail("a",id).items[0];
  assert.deepEqual([originalItem.question,originalItem.transcriptionStatus,originalItem.status],["","source_only","correct"]);
  batches.action("a",id,act("append",{pages:[photo()]}));
  for(let i=0;i<2;i++) {
    await run();assert.equal(batches.detail("a",id).status,"queued");assert.equal(store.list("a").length,0);
    now=batches.nextTime();
  }
  await run();const updated=batches.detail("a",id).items[0];
  assert.equal(updated.id,originalItem.id);assert.equal(updated.question,revised.question);
  assert.equal(updated.transcriptionStatus,undefined);assert.deepEqual(updated.sourcePages,[1,2]);
  assert.equal(store.get("a",updated.recordId).question,revised.question);
  const odd=calls.slice(1).filter(c=>oddGroup(c.m)),even=calls.slice(1).filter(c=>!oddGroup(c.m));
  assert.deepEqual(odd.map(c=>c.m.allowExactCalculation),[true,false,false]);
  assert.ok(odd.every(c=>c.m.knownItems.length===1));assert.equal(even.length,1);assert.equal(even[0].m.knownItems,undefined);
});
test("manual retry after a permanent group access failure leaves the completed group intact",async t=>{
  const {batches,id,act,store}=packet(t);let fail=true;
  const calls=serveModel(t,m=>{
    if (oddGroup(m) && fail) return Response.json({error:{code:"invalid_api_key"}},{status:401});
    return envelope(m,packetRows(m));
  });
  const run=()=>batches.process("a",id,env,Date.now()+300000);
  await run();
  const failed=batches.detail("a",id);
  assert.equal(failed.status,"failed");assert.equal(failed.issue,"service");assert.deepEqual(failed.items,[]);
  assert.equal(store.one("SELECT reason FROM activity_delivery WHERE status='failed'").reason,"authentication");
  assert.deepEqual(store.list("a"),[]);assert.equal(batches.nextTime(),null);
  fail=false;batches.action("a",id,act("retry"));await run();
  assert.equal(batches.detail("a",id).status,"ready");
  assert.equal(calls.filter(c=>!oddGroup(c.m)).length,1);
  const retries=calls.filter(c=>oddGroup(c.m));assert.equal(retries.length,2);assert.notEqual(retries[0].key,retries[1].key);
});

test("a version-three dense short homework retries with two full-context groups and keeps only surviving checked items",async t=>{
  const {batches,input,id,photo,store,storage}=fixture(t);
  input.kind="homework";input.pages.push(photo(),photo(),photo());
  let now=Date.now(),evenAttempts=0;
  t.mock.method(Date,"now",()=>now);
  const stream=streamFixture();
  const checked={...row(1,"wrong"),sourcePages:[1,3],inkPage:4};
  const second=row(2,"correct",2);
  const calls=serveModel(t,m=>{
    if (m.targetStartPages.length===4) return stream.response;
    assert.equal(m.allowExactCalculation,false);
    if (m.targetStartPages.includes(1)) return envelope(m,[checked]);
    if (!evenAttempts++) return new Response(null,{status:503});
    return envelope(m,[second]);
  });
  batches.create("a",id,input);
  const legacy=batches.get("a",id);legacy._job.planVersion=3;batches.save("a",legacy);
  const run=api=>api.process("a",id,env,now+300000);
  const work=run(batches);await pause();
  stream.delta('{"items":['+JSON.stringify(second));await pause();
  assert.deepEqual(batches.detail("a",id).progress.verifiedItems,[{page:2,number:"2",status:"correct",provisional:true}]);
  stream.finish({title:"合成",items:[second],pageChecks:[{page:2,numbers:["2"]}]});await work;
  const restored=new Batches(new NotebookStore(storage));
  assert.deepEqual(restored.detail("a",id).progress.verifiedItems,[]);
  assert.equal(store.list("a").length,0);
  now=restored.nextTime();await run(restored);
  const partial=restored.detail("a",id);
  assert.deepEqual(partial.progress.verifiedItems,[{page:1,number:"1",status:"wrong"}]);
  assert.deepEqual(restored.list("a")[0].progress,partial.progress);
  assert.deepEqual(partial.items,[]);assert.equal(store.list("a").length,0);
  now=restored.nextTime();await run(restored);
  assert.deepEqual(calls.map(c=>c.images),[4,4,4,4]);
  assert.deepEqual(calls.map(c=>c.m.targetStartPages),[[1,2,3,4],[1,3],[2,4],[2,4]]);
  assert.equal(calls[2].key,calls[3].key);assert.notEqual(calls[0].key,calls[1].key);
  const done=restored.detail("a",id);
  assert.equal(done.status,"ready");assert.deepEqual(done.items.map(i=>i.status),["wrong","correct"]);
  assert.equal(store.list("a").length,1);
  const timings=store.sql.exec("SELECT body FROM activity_attempt_timing ORDER BY started,rowid").toArray().map(r=>JSON.parse(r.body));
  assert.equal(timings.length,4);assert.deepEqual(timings.map(r=>r.pages),[4,4,4,4]);
  assert.deepEqual(timings.map(r=>r.group).sort(),[1,1,2,2]);
  assert.ok(timings.every(r=>r.stage==="review" && r.startedAt<=r.headersAt && r.finishedAt>=r.headersAt));
  assert.ok(!JSON.stringify(timings).includes(checked.question));
});

test("after a restart late rows and the final answer of a retired homework attempt cannot resurrect its preview",async t=>{
  const {batches,input,id,store,storage}=fixture(t);
  input.kind="homework";
  const retired=streamFixture(),replacement=streamFixture();
  scriptedModel(t,[retired.response,replacement.response]);
  batches.create("a",id,input);
  const run=api=>api.process("a",id,env,Date.now()+60000);
  const old=run(batches);await pause();
  retired.delta('{"items":['+JSON.stringify(row("旧","wrong")));await pause();
  const fresh=new Batches(new NotebookStore(storage));
  assert.equal(fresh.detail("a",id).progress.verifiedItems[0].number,"旧");
  fresh.recoverInterrupted();assert.deepEqual(fresh.detail("a",id).progress.verifiedItems,[]);
  const next=run(fresh);await pause();
  const correct=row("新","correct");
  replacement.delta('{"items":['+JSON.stringify(correct));await pause();
  retired.delta(","+JSON.stringify(row("迟到","wrong")));await pause();
  assert.deepEqual(fresh.detail("a",id).progress.verifiedItems,[{page:1,number:"新",status:"correct",provisional:true}]);
  retired.finish({title:"旧",items:[row("旧","wrong")]});await old;
  replacement.finish({title:"新",items:[correct],pageChecks:[{page:1,numbers:[correct.number]}]});await next;
  assert.deepEqual(fresh.detail("a",id).items.map(i=>i.number),["新"]);assert.deepEqual(store.list("a"),[]);
});

test("queue admission is idempotent, bounded and private; eligible accounts rotate durably while retry timers wait",async t=>{
  const {batches,store,storage,input,photo}=fixture(t);
  let now=Date.now();t.mock.method(Date,"now",()=>now);
  const submit=(uid,data)=>{now++;return batches.create(uid,randomUUID(),data);};
  const queue=Array.from({length:12},()=>submit("a",input));
  assert.deepEqual(queue.map(b=>b.progress.queuePosition),Array.from({length:12},(_,i)=>i+1));
  assert.equal(batches.create("a",queue[11].id,input).progress.queuePosition,12);
  assert.throws(()=>submit("a",input),{status:429});
  const b=submit("b",{...input,pages:[photo("b")]});
  store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES('c','c','c',zeroblob(16),zeroblob(32))");
  const c=submit("c",{...input,pages:[photo("c")]});
  assert.equal(b.progress.queuePosition,1);assert.equal(c.progress.queuePosition,1);
  scriptedModel(t,[new Response(null,{status:503,headers:{"Retry-After":"240"}}),[],[],[]]);
  const next=async uid=>{
    const api=new Batches(new NotebookStore(storage));
    const pick=api.next();assert.equal(pick.uid,uid);
    await api.process(uid,pick.id,env,now+60000);return pick.id;
  };
  assert.equal(await next("a"),queue[0].id);
  assert.equal(await next("b"),b.id);assert.equal(await next("c"),c.id);
  assert.equal(await next("a"),queue[1].id);
  assert.equal(batches.detail("a",queue[2].id).progress.queuePosition,1);
  assert.equal(batches.detail("a",queue[0].id).progress.queuePosition,undefined);
  // 11 jobs remain. Fill with individually valid accounts until the global ceiling is reached.
  for (let n=0;n<8;n++) {
    const uid="cohort-"+n;
    store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",uid,uid,uid);
    const data={...input,pages:[photo(uid)]};
    const room=Math.min(12,96-11-12*n);
    for(let i=0;i<room;i++) submit(uid,data);
    if(room<12) assert.throws(()=>submit(uid,data),{status:429});
  }
  assert.equal(store.one("SELECT COUNT(*) AS n FROM study_batches WHERE json_extract(body,'$.status')='queued'").n,96);
});

test("only a classified temporary 403 is retried once using the same request, across dispatch restarts",async t=>{
  for (const [code,fails] of [["server_is_overloaded",1],[null,2],["insufficient_permissions",1],["unsupported_country_region_territory",1],["unknown_denial_marker",1]]) {
    await t.test(String(code),async t=>{
      const {batches,input,id,store,storage}=fixture(t);let now=Date.now();
      t.mock.method(Date,"now",()=>now);
      const calls=scriptedModel(t,[...Array.from({length:fails},()=>Response.json({error:{code}},{status:403,headers:{"Retry-After":"9"}})),[row("1","correct")]]);
      batches.create("a",id,input);const run=api=>api.process("a",id,env,now+60000);
      await run(batches);
      const rest=new Batches(new NotebookStore(storage));
      if(code===null || code==="server_is_overloaded") {
        assert.equal(rest.detail("a",id).status,"queued");assert.equal(rest.nextTime(),now+9000);
        now+=9000;await run(rest);assert.equal(calls.length,2);assert.equal(calls[1].requestKey,calls[0].requestKey);
      } else assert.equal(calls.length,1);
      assert.equal(rest.detail("a",id).status,code==="server_is_overloaded"?"ready":"failed");
      assert.equal(rest.nextTime(),null);assert.deepEqual(store.list("a"),[]);
    });
  }
});

test("only verified prior question counts rebalance full-image groups; old in-flight two-page homework keeps its original contract",async t=>{
  const groups=reviewGroups(6,{counts:[8,6,1,0,0,0]});
  assert.deepEqual(groups.map(g=>g.targetStartPages),[[1,4,6],[2,3,5]]);
  assert.deepEqual(groups.map(g=>g.pages),[[1,2,3,4,5,6],[1,2,3,4,5,6]]);
  const {batches,id,input,photo}=fixture(t);
  input.kind="homework";input.pages.push(photo());batches.create("a",id,input);
  const old=batches.get("a",id);old._job.planVersion=2;batches.save("a",old);
  const calls=serveModel(t,m=>envelope(m,[]));
  await batches.process("a",id,env,Date.now()+60000);
  assert.deepEqual(calls.map(c=>c.m.targetStartPages),[[1],[2]]);
});

test("regional hold retains one confirmation until authorized recovery, surviving retries and a fresh isolate", async t=>{
  const {store,id,batches,input,act}=fixture(t);
  const blocked=Response.json({error:{code:"unsupported_country_region_territory"}},{status:403,
    headers:{"x-request-id":"req_aaaaaaaaaaaaaaaa","cf-ray":"0123456789abcdef-HKG"}});
  const calls=scriptedModel(t,[[row(1,"uncertain")],blocked,[row(1,"wrong")]]);
  const run=api=>api.process("a",id,env,Date.now()+30000);
  batches.create("a",id,input);await run(batches);
  const itemId=batches.detail("a",id).items[0].id;
  const details={itemId,text:"补充说明"}, original=act("confirm",details);
  batches.action("a",id,original);
  assert.equal(batches.action("a",id,act("confirm",details)).status,"queued");
  assert.throws(()=>batches.action("a",id,{...original,text:"changed"}),{status:409});
  await run(batches);
  const api=new Batches(store);
  assert.equal(api.next(),null);assert.equal(api.detail("a",id).issue,"access_hold");
  assert.equal(api.list("a")[0].issue,"access_hold");
  assert.equal(api.action("a",id,act("retry")).issue,"access_hold");
  assert.equal(api.action("a",id,act("confirm",details)).issue,"access_hold");
  assert.throws(()=>api.action("a",id,act("append",{pages:input.pages})),{status:409});
  assert.equal(api.nextTime(),null);
  const trace=store.one("SELECT body FROM activity_attempt_timing WHERE json_extract(body,'$.status')=403");
  assert.equal(JSON.parse(trace.body).requestId,"req_aaaaaaaaaaaaaaaa");
  assert.equal(JSON.parse(trace.body).rayId,"0123456789abcdef");
  const hold=api.recoverAccess("a",id);
  assert.ok(!JSON.stringify(api.detail("a",id)).includes(hold.holdId));
  assert.throws(()=>api.recoverAccess("b",id),{status:404});
  assert.throws(()=>api.recoverAccess("a",id,randomUUID()),{status:409});
  assert.equal(api.recoverAccess("a",id,hold.holdId).resumed,true);
  assert.throws(()=>api.recoverAccess("a",id,hold.holdId),{status:409});
  assert.equal(api.get("a",id)._job.text,details.text);
  await run(api);
  assert.notEqual(calls[1].requestKey,calls[2].requestKey);
  const done=api.action("a",id,act("confirm",details));
  assert.equal(done.actionState,"already_updated");assert.equal(done.status,"ready");
  assert.equal(store.one("SELECT COUNT(*) n FROM records WHERE uid='a'").n,1);
  assert.equal(api.action("a",id,original).items[0].confirmed,true);
  assert.equal(calls.length,3);
});

function setPhotoBytes(store,pictureId,size) {
  const bytes=new Uint8Array(size);bytes.set([255,216,255,1]);
  store.sql.exec("UPDATE pictures SET jpeg=? WHERE uid=? AND id=?",bytes,"a",pictureId);
}

test("same eight ordered JPEGs reuse evidence, never verdicts; changed bytes invalidate the map",async t=>{
  const {batches,store}=fixture(t);
  function submit({change=false,kind="exam",uid="a"}={}) {
    const pages=Array.from({length:8},(_,i)=>{
      const pid=randomUUID(),bytes=new Uint8Array(500000);
      bytes.set([255,216,255,i]);if (change && i===7) bytes[bytes.length-1]=1;
      store.putPicture(uid,pid,bytes);return {pictureId:pid};
    });
    const id=randomUUID();batches.create(uid,id,{title:"",pages,kind});return id;
  }
  let wrong=false;
  const calls=serveModel(t,m=>envelope(m,m.targetStartPages.map(page=>{
    assert.ok(m.pageNumbers.includes(page));
    assert.ok(m.pageNumbers.includes(page%2?page+1:page-1));
    return {...row(page,wrong && page===3?"wrong":"correct",page),sourcePages:[page],inkPage:page%2?page+1:page-1};
  })));
  const run=async(uid,id)=>{
    const before=calls.length;
    await batches.process(uid,id,env,Date.now()+300000);
    const detail=batches.detail(uid,id);
    assert.equal(detail.status,"ready");assert.equal(detail.items.length,8);
    return calls.slice(before).reduce((total,c)=>total+c.images,0);
  };
  assert.equal(await run("a",submit()),16);
  wrong=true;
  const second=submit();
  assert.equal(await run("a",second),8);
  assert.equal(batches.detail("a",second).wrongCount,1);
  assert.equal(store.list("a").length,1);
  assert.ok(calls.slice(-2).every(c=>c.m.knownItems.length===4));
  assert.equal(await run("a",submit({change:true})),16);
  assert.equal(await run("b",submit({uid:"b"})),16);
});

test("a gap in both the response and the page check cannot silently erase a question",async t=>{
  const {batches,store,id}=packet(t,2);
  let now=Date.now();t.mock.method(Date,"now",()=>now);
  const calls=serveModel(t,m=>{
    if (!oddGroup(m)) return envelope(m,[]);
    const nums=m.allowExactCalculation?[1,3]:[1,2,3];
    return envelope(m,nums.map(n=>row(n,n===2?"wrong":"correct")));
  });
  await batches.process("a",id,env,now+300000);
  assert.equal(batches.detail("a",id).status,"queued");
  assert.deepEqual(store.list("a"),[]);
  now=batches.nextTime();
  await batches.process("a",id,env,now+300000);
  assert.deepEqual(batches.detail("a",id).items.map(r=>r.number),["1","2","3"]);
  assert.equal(store.list("a").length,1);
  assert.equal(calls.filter(c=>!oddGroup(c.m)).length,1);
  const sheet={page:1,numbers:["５（１）","5(3)"]},rows=sheet.numbers.map(n=>row(n,"correct"));
  assert.equal(checksMatch([sheet],rows,[1]),false);
  assert.equal(checksMatch([sheet],rows,[1],{page:1,number:"5(2)"}),true);
  assert.equal(checksMatch([{...sheet,jumpVerified:true}],rows,[1]),true);
  assert.equal(checksMatch([{...sheet,jumpVerified:true,complete:false}],rows,[1]),false);
});

test("homework saves the complete first item before the page map arrives and uses it once at publication",async t=>{
  const {batches,input,id,photo,store}=fixture(t);
  input.kind="homework";input.pages.push(photo(),photo());
  const seed={...row("1","wrong"),sourcePages:[1]},other={...row("2","correct",2),sourcePages:[2]};
  const stream=streamFixture(),held=Promise.withResolvers();
  const plan=[{page:1,numbers:["1"],contextPages:[1]},{page:2,numbers:["2"],contextPages:[2]},{page:3,numbers:[],contextPages:[3]}];
  const calls=serveModel(t,async m=>{
    if (m.reviewPhase==="firstItem") return stream.response;
    if (m.targetStartPages.includes(1)) assert.deepEqual(m.completedItem,{page:1,number:"1"});
    if (m.targetStartPages.includes(2)) assert.deepEqual(m.knownItems,[{page:2,number:"2"}]);
    await held.promise;
    return envelope(m,m.targetStartPages.includes(2)?[other]:[]);
  });
  setPhotoBytes(store,input.pages[0].pictureId,131073);
  batches.create("a",id,input);
  const work=batches.process("a",id,env,Date.now()+300000);await pause();
  stream.delta('{"title":"","items":['+JSON.stringify(seed));await pause();
  const hint={page:1,number:"1",status:"wrong"};
  assert.deepEqual(batches.detail("a",id).progress.verifiedItems,[hint]);
  assert.equal(batches.get("a",id).items[0].feedback,seed.feedback);
  assert.equal(store.list("a").length,0);
  stream.finish({title:"",items:[seed],pagePlan:plan});await pause();
  assert.equal(calls.length,3);assert.notEqual(calls[0].key,calls[1].key);
  assert.deepEqual(batches.detail("a",id).progress.verifiedItems,[hint]);
  held.resolve();await work;
  assert.equal(batches.detail("a",id).status,"ready");assert.equal(store.list("a").length,1);
  assert.deepEqual(batches.detail("a",id).items.map(i=>i.number),["1","2"]);
});

test("lost page index resumes all-page checks without grading the first verified answer again",async t=>{
  const {batches,input,id,photo,storage,store}=fixture(t);let now=Date.now();
  t.mock.method(Date,"now",()=>now);input.kind="homework";input.pages.push(photo(),photo());
  const seed={...row("1","correct"),sourcePages:[1]},stream=streamFixture();
  const calls=serveModel(t,m=>m.reviewPhase?stream.response:envelope(m,[]));
  setPhotoBytes(store,input.pages[0].pictureId,131073);
  batches.create("a",id,input);const work=batches.process("a",id,env,now+300000);await pause();
  stream.delta('{"items":['+JSON.stringify(seed));await pause();stream.interrupt();await work;
  const recovered=new Batches(new NotebookStore(storage));recovered.recoverInterrupted();now=recovered.nextTime();
  await recovered.process("a",id,env,now+300000);
  assert.deepEqual(calls.map(c=>c.images),[3,3,3]);assert.deepEqual(calls.find(c=>c.m.completedItem).m.completedItem,{page:1,number:"1"});
  assert.deepEqual(recovered.detail("a",id).items.map(i=>i.number),["1"]);
});

test("page ownership, evidence and inventory remain separate when weight and answer sheets differ",()=>{
  const plan=Array.from({length:6},(_,i)=>({page:i+1,numbers:i<4?["1","2","3","4"].slice(0,i+1):[],contextPages:i<4?[i+1,6]:[i+1]}));
  assert.ok(readPagePlan(plan,6,{page:1,number:"1"}));
  assert.equal(readPagePlan(plan,6,{page:1,number:"3"}),null);
  assert.equal(readPagePlan([...plan.slice(0,5),plan[0]],6),null);
  const groups=reviewGroups(6,{pagePlan:plan});
  assert.deepEqual(groups.flatMap(g=>g.targetStartPages).sort(),[1,2,3,4,5,6]);
  assert.equal(groups[0].weight,groups[1].weight);
  for (const g of groups) assert.ok(g.pages.includes(6));
  assert.ok(groups.reduce((s,g)=>s+g.pages.length,0)<12);
  const history=previousPagePlan([{page:1,number:"1",sourcePages:[1,2],inkPage:3}],3,4);
  assert.deepEqual(history[0].contextPages,[1,2,3,4]);assert.deepEqual(history[3].contextPages,[]);
});

test("an uncertain verdict from reduced context is retried with full originals before publication",async t=>{
  const {batches,input,id,photo,store}=fixture(t);input.kind="homework";
  for(let i=1;i<5;i++) input.pages.push(photo());
  let now=Date.now();t.mock.method(Date,"now",()=>now);
  const plan=input.pages.map((_,i)=>({page:i+1,numbers:i===0?["1"]:[],contextPages:[i+1]}));
  const calls=serveModel(t,m=>{
    if (m.reviewPhase) return {title:"",items:[],pagePlan:plan};
    if (!m.targetStartPages.includes(1)) return envelope(m,[]);
    const whole=m.pageNumbers.length===5;
    return envelope(m,[{...row(1,whole?"wrong":"uncertain"),sourcePages:whole?[1,5]:[1],inkPage:whole?5:1}]);
  });
  batches.create("a",id,input);await batches.process("a",id,env,now+300000);
  assert.equal(batches.detail("a",id).status,"queued");assert.equal(store.list("a").length,0);
  now=batches.nextTime();await batches.process("a",id,env,now+300000);
  const done=batches.detail("a",id);
  assert.equal(done.status,"ready");assert.equal(done.items[0].inkPage,5);
  assert.ok(calls.some(c=>c.images<5));assert.equal(calls.at(-1).images,5);
});

test("a delayed confirmation survives six temporary failures without student resubmission", async t=>{
  const {store,id,batches,input,act}=fixture(t);
  let now=Date.now();t.mock.method(Date,"now",()=>now);
  const calls=scriptedModel(t,[[row(1,"uncertain")],...Array.from({length:6},()=>new Response(null,{status:503})),[row(1,"correct")]]);
  const run=api=>api.process("a",id,env,now+60000);
  batches.create("a",id,input);await run(batches);
  const itemId=batches.detail("a",id).items[0].id;
  batches.action("a",id,act("confirm",{itemId,text:"补充作答"}));
  for (let i=0;i<6;i++) {
    await run(new Batches(store));
    assert.equal(batches.detail("a",id).status,"queued");
    if(i===5) assert.equal(batches.nextTime()-now,1800000);
    now=batches.nextTime();
  }
  await run(batches);
  assert.equal(batches.detail("a",id).status,"ready");
  assert.equal(batches.detail("a",id).items[0].status,"correct");
  assert.equal(new Set(calls.slice(1).map(c=>c.requestKey)).size,1);
});

test("new two-page homework starts both independently owned pages together with full original context",async t=>{
  const {batches,input,id,photo,store}=fixture(t);input.kind="homework";input.pages.push(photo());
  const held=Promise.withResolvers();
  const calls=serveModel(t,async m=>{
    assert.equal(m.reviewPhase,undefined);assert.deepEqual(m.pageNumbers,[1,2]);
    const [page]=m.targetStartPages;
    if (page===2) await held.promise;
    return envelope(m,[{...row("1",page===1?"wrong":"correct",page),sourcePages:[1,2]}]);
  });
  setPhotoBytes(store,input.pages[0].pictureId,131073);
  batches.create("a",id,input);const work=batches.process("a",id,env,Date.now()+300000);await pause();
  assert.equal(calls.length,2);assert.deepEqual(batches.detail("a",id).progress.verifiedItems,[{page:1,number:"1",status:"wrong"}]);
  assert.equal(store.list("a").length,0);held.resolve();await work;
  assert.deepEqual(batches.detail("a",id).items.map(i=>i.page),[1,2]);assert.equal(store.list("a").length,1);
});

test("an isolate restart after the first verdict discards a late response from the retired lease",async t=>{
  const {batches,input,id,photo,storage,store}=fixture(t);input.kind="homework";input.pages.push(photo(),photo());
  const seed={...row("1","wrong",2),sourcePages:[2]},stream=streamFixture();
  const calls=serveModel(t,m=>m.reviewPhase?stream.response:envelope(m,[]));
  setPhotoBytes(store,input.pages[0].pictureId,131073);
  batches.create("a",id,input);const old=batches.process("a",id,env,Date.now()+300000);await pause();
  stream.delta('{"items":['+JSON.stringify(seed));await pause();
  const restored=new Batches(new NotebookStore(storage));restored.recoverInterrupted();await restored.process("a",id,env,Date.now()+300000);
  stream.finish({title:"old",items:[{...seed,status:"correct"}],pagePlan:[]});await old;
  const result=restored.detail("a",id);assert.equal(result.status,"ready");assert.equal(result.items.length,1);
  assert.equal(result.items[0].status,"wrong");assert.notEqual(result.title,"old");
  assert.equal(calls.filter(c=>c.m.reviewPhase).length,1);
});
test("a contradictory first-item envelope retracts the early verdict before the full-page recheck",async t=>{
  const {batches,input,id,photo,store}=fixture(t);input.kind="homework";input.pages.push(photo(),photo());
  let now=Date.now();t.mock.method(Date,"now",()=>now);
  const seed={...row("1","wrong",2),sourcePages:[2]},stream=streamFixture(),changed={...seed,status:"correct"};
  serveModel(t,m=>{
    if (m.reviewPhase) return stream.response;
    assert.equal(m.completedItem,undefined);assert.equal(m.pageNumbers.length,3);
    return envelope(m,m.targetStartPages.includes(2)?[changed]:[]);
  });
  setPhotoBytes(store,input.pages[0].pictureId,131073);
  batches.create("a",id,input);const work=batches.process("a",id,env,now+300000);await pause();
  stream.delta('{"items":['+JSON.stringify(seed));await pause();
  stream.finish({title:"",items:[changed],pagePlan:[]});await work;
  assert.deepEqual(batches.detail("a",id).progress.verifiedItems,[]);assert.equal(store.list("a").length,0);
  now=batches.nextTime();await batches.process("a",id,env,now+300000);
  assert.equal(batches.detail("a",id).items[0].status,"correct");assert.equal(store.list("a").length,0);
});

test("fresh short homework keeps a single full-packet call through the inclusive compact byte limit",async t=>{
  for (const [total,expectedCalls] of [[131071,1],[131072,1],[131073,2]]) await t.test(String(total),async t=>{
    const {batches,input,id,photo,store}=fixture(t);input.kind="homework";input.pages.push(photo());
    setPhotoBytes(store,input.pages[0].pictureId,total-4);
    const calls=serveModel(t,m=>envelope(m,m.targetStartPages.map(page=>({...row(page,"correct",page),sourcePages:[page]}))));
    batches.create("a",id,input);await batches.process("a",id,env,Date.now()+300000);
    assert.equal(calls.length,expectedCalls);assert.ok(calls.every(c=>c.images===2 && !c.m.reviewPhase));
    assert.equal(batches.detail("a",id).items.length,2);
  });
});

test("a fully split parent counts towards page coverage without masking missing parents or subparts",()=>{
  const matches=numbers=>checksMatch([{page:1,numbers,complete:true,jumpVerified:false}],numbers.map(n=>row(n,"correct")),[1]);
  assert.equal(matches(["1","2","３（１）","3(2)","3(3)","4(1)","4(2)","5","6"]),true);
  assert.equal(matches(["1","2. （1）","2 (2)","3"]),true);
  assert.equal(matches(["1","2. （1）","2 (3)","3"]),false);
  assert.equal(matches(["1","3(1)","3(2)","4"]),false);
  assert.equal(matches(["1(1)","3(1)"]),false);
  assert.equal(matches(["1","2(1)","2(3)","3"]),false);
  assert.equal(matches(["(1)","(2)","(4)"]),false);
});

test("a single page with nested questions and an out-of-frame annotation commits once without rewriting evidence",async t=>{
  const {batches,store,id,input}=fixture(t);
  input.kind="homework";
  const items=["1","2","3(1)","3(2)","3(3)","4(1)","4(2)","5","6"].map(n=>row(n,n==="3(1)"?"wrong":"correct"));
  items[2].box=[0.73,0.8,0.5,0.1];
  const calls=scriptedModel(t,[items]);
  batches.create("a",id,input);
  await batches.process("a",id,env,Date.now()+60000);
  const result=batches.detail("a",id);
  assert.equal(result.status,"ready");assert.equal(result.items.length,9);
  assert.equal(result.items[2].box,undefined);assert.equal(result.items[2].question,items[2].question);
  assert.deepEqual(result.items[1].box,items[1].box);
  assert.equal(calls.length,1);assert.equal(store.list("a").length,1);
  assert.equal(batches.nextTime(),null);
});

test("real gaps fail closed with a bounded audit, then resume a legacy paused review on a fresh clock",async t=>{
  const {batches,store,id,input,act}=fixture(t);
  const start=Date.now();
  let now=start;
  t.mock.method(Date,"now",()=>now);
  input.kind="homework";
  const errors=[];
  batches.onError=(ref,reason)=>errors.push([ref,reason,store.one("SELECT status FROM activity_events WHERE ref=?",ref).status]);
  const missing=[row(1,"wrong"),row(3,"correct")];
  const calls=scriptedModel(t,[missing,missing,missing,[...missing,row(2,"correct")]]);
  batches.create("a",id,input);
  for(let i=0;i<3;i++) {
    await batches.process("a",id,env,now+60000);
    if(i<2) now=batches.nextTime();
  }
  const failed=batches.detail("a",id);
  assert.equal(failed.status,"failed");assert.equal(failed.issue,"verification");
  assert.equal(batches.nextTime(),null);assert.equal(store.list("a").length,0);
  assert.equal(calls.length,3);
  const failedRef=store.one("SELECT ref FROM activity_events WHERE status='failed'").ref;
  assert.deepEqual(errors,["pending","pending","failed"].map(status=>[failedRef,"invalid_output",status]));
  assert.equal(calls[1].material.previousCheck,"存在未经确认的跳号");
  assert.ok(calls[2].material.finalAudit);
  const logs=store.sql.exec("SELECT body FROM activity_attempt_timing").toArray();
  assert.equal(logs.length,3);
  for(const log of logs) {
    assert.equal(JSON.parse(log.body).validation,"number_gap");
    assert.ok(!log.body.includes(missing[0].question));
  }
  const legacy=batches.get("a",id);
  delete legacy._job.validation;
  legacy.issue="temporary";batches.save("a",legacy);
  now+=75*60000;
  const resumed=now;
  batches.action("a",id,act("retry"));
  assert.equal(batches.list("a")[0].progress.resumedAt,resumed);
  assert.equal(batches.detail("a",id).progress.startedAt,start);
  now+=47000;
  await batches.process("a",id,env,now+60000);
  const done=batches.detail("a",id);
  assert.equal(calls[3].material.allowExactCalculation,false);
  assert.equal(done.status,"ready");assert.equal(store.list("a").length,1);
  assert.equal(done.reviewTiming.resumedAt,resumed);
  assert.equal(batches.list("a")[0].reviewTiming.completedAt,now);
});
