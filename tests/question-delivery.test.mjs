import test from "node:test";
import assert from "node:assert/strict";
import {practiceFailure, pendingDelivery, pendingMessage, queuedTurnIds, requestJSON, requestTime, saveRecordTurns} from "../web/study.js";
import {confirmTabUser} from "../web/session-data.js";

test("turn progress distinguishes a receipt from model execution", () => {
  for (const mode of ["solve","followup","practice","grade"]) {
    assert.equal(pendingMessage({}, {mode}),"已接收，等待进度更新…");
    assert.match(pendingMessage({phase:"queued"}, {mode}),/排队/);
    assert.match(pendingMessage({queuePosition:3}, {mode}),/第 3 位/);
    assert.match(pendingMessage({phase:"running"}, {mode}),/正在/);
    assert.match(pendingMessage({phase:"queued",queuePosition:2,retrying:true}, {mode}),/自动重试/);
  }
});

test("a phone behind the server clock can retry an offline turn without changing replay receipts", t => {
  t.mock.method(Date, "now", () => 1000);
  const turn = {id:"solve", recentRequestedAt:6000, error:"离线"};
  assert.equal(requestTime(turn), 6001);
  const submitted = {...turn, recentRequestedAt:requestTime(turn), error:""};
  assert.equal(requestTime(submitted), 6001);
  assert.equal(requestTime(submitted, true), 6002);
  assert.equal(requestTime({}), 1000);
  assert.equal(requestTime({...turn, recentRequestedAt:500}), 1000);
});

test("merged record saves only enqueue the matching explicit, unanswered submissions", () => {
  const item={id:"question",events:["old","new","practice","done","superseded"].map(id=>({id,recentRequestedAt:33}))};
  item.events[3].reply={answer:"done"};
  const submissions=new Map(["new","practice","done","other","superseded"].map(id=>[id,{
    recordId:id==="other"?"other record":"question",action:{recentRequestedAt:id==="superseded"?12:33}}]));
  assert.equal(queuedTurnIds(item,submissions),"new,practice");
});

test("atomic enqueue PUT retries without changing admission marker, save ID or snapshot",async t=>{
  confirmTabUser("student","session");
  t.mock.method(globalThis,"setTimeout",callback=>queueMicrotask(callback));
  const attempts=[], messages=[];
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    attempts.push([options.body,options.headers["X-Huihui-Enqueue"],options.headers["X-Huihui-Save-Id"]]);
    return attempts.length===1 ? Response.json({code:"queue_full",saved:false},{status:429}) : Response.json({ok:true});
  });
  const result=await requestJSON("/api/records/r",{method:"PUT",headers:{"X-Notebook-User":"student","X-Huihui-Enqueue":"turn","X-Huihui-Save-Id":"save"},body:"same"},30000,{onQueueWait:m=>messages.push(m)});
  assert.deepEqual(attempts,[["same","turn","save"],["same","turn","save"]]);
  assert.match(messages[0],/正在等待提交/);assert.equal(result.data.ok,true);
});

test("a coalesced offline snapshot admits turns in groups of six and retries the current group",async t=>{
  confirmTabUser("student","session");
  t.mock.method(globalThis,"setTimeout",callback=>queueMicrotask(callback));
  const snapshot={saveId:"one-save",body:"same record",enqueue:"a,b,c,d,e,f,g,h,i,j,k,l,m"};
  const attempts=[],waiting=[];
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(options.headers["X-Huihui-Save-Id"],snapshot.saveId);
    assert.equal(options.body,snapshot.body);
    attempts.push(options.headers["X-Huihui-Enqueue"]);
    return attempts.length===2 ? Response.json({code:"queue_full",saved:false},{status:429}) : Response.json({ok:true});
  });
  const saved=await saveRecordTurns("student","r",snapshot,(_message,ids)=>waiting.push(ids));
  assert.equal(saved.data.ok,true);
  assert.deepEqual(attempts,["a,b,c,d,e,f","g,h,i,j,k,l","g,h,i,j,k,l","m"]);
  assert.deepEqual(waiting,[["g","h","i","j","k","l"]]);
  await saveRecordTurns("student","r",{...snapshot,enqueue:""},()=>{});
  assert.equal(attempts.at(-1),undefined);
});

test("reconnects the same saved followup PUT and status GET, stops on a denied session", async t => {
  const headers = {"X-Notebook-User":"student"};
  confirmTabUser("student","session-cycle");
  globalThis.window = new EventTarget();
  t.after(() => { delete globalThis.window; });
  t.mock.method(globalThis,"setTimeout", cb => { queueMicrotask(cb); });
  const responses = [new TypeError("connection lost"),new Response("",{status:503}),Response.json({ok:true}),
    new Response("",{status:502}),Response.json({state:"done"}),Response.json({error:"请重新登录"},{status:401})];
  const attempts = [];
  t.mock.method(globalThis,"fetch",async (url,options) => {
    attempts.push([url,options.method,options.body]);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  const snapshot = JSON.stringify({events:[{id:"turn",mode:"followup",message:"原追问"}]});
  const saved = await requestJSON("/api/records/item",{method:"PUT",body:snapshot,headers});
  assert.deepEqual(saved.data,{ok:true});
  assert.deepEqual(attempts,Array(3).fill(["/api/records/item","PUT",snapshot]));
  const status = await requestJSON("/api/tutor/item/turn",{method:"GET",headers});
  assert.equal(status.data.state,"done");
  assert.equal((await requestJSON("/api/tutor/item/turn",{method:"GET",headers})).response.status,401);
  assert.equal(attempts.length,6);
});

test("only saved learning POSTs use queue Retry-After and a finite admission budget", async t => {
  const headers={"X-Notebook-User":"student"}, seen=[];
  confirmTabUser("student","session");
  let now=10000;
  const delays=[];
  t.mock.method(Date,"now",()=>now);
  t.mock.method(globalThis,"setTimeout",(callback,ms)=>{delays.push(ms); now+=ms; queueMicrotask(callback);});
  const full=()=>Response.json({error:"busy",code:"queue_full",saved:true},{status:429,headers:{"Retry-After":"2"}});
  let responses=[full(),Response.json({ok:true}),full(),full(),Response.json({error:"quota"},{status:429}),full(),full()];
  t.mock.method(globalThis,"fetch",async (url,options)=>{seen.push(options.body);return responses.shift();});
  const options={method:"POST",headers,body:'{"eventId":"same"}'};
  const notices=[];
  const accepted=await requestJSON("/api/questions",options,100,{queueBudget:5000,onQueueWait:m=>notices.push(m)});
  assert.equal(accepted.data.ok,true);assert.deepEqual(delays,[2000]);assert.equal(seen[0],seen[1]);assert.equal(notices.length,1);
  assert.equal((await requestJSON("/api/login",options,9000)).response.status,429);
  assert.equal((await requestJSON("/api/tutor/item/turn",{method:"GET",headers},9000)).response.status,429);
  assert.equal((await requestJSON("/api/tutor",options,9000)).data.error,"quota");
  assert.equal((await requestJSON("/api/tutor",options,3500)).data.code,"queue_full");
  assert.deepEqual(delays,[2000,2000]); assert.equal(responses.length,0);
});


test("unconfirmed turns reserve the lane until their recovery window ends or a terminal receipt arrives", () => {
  for (const mode of ["solve", "followup", "practice", "grade"]) {
    const event = {mode, recentRequestedAt:500};
    const issue = {until:6000};
    const coldJob = {state:"interrupted", next:Infinity};
    assert.equal(pendingDelivery(event, issue, coldJob, 5999), true);
    assert.equal(pendingDelivery(event, issue, {state:"pending"}, 6000), false);
    assert.equal(pendingDelivery({...event, error:"权限不足"}, issue, null, 5999), false);
    assert.equal(pendingDelivery({...event, reply:{answer:"已完成"}}, issue, null, 5999), false);
    assert.equal(pendingDelivery(event, null, coldJob, 1000), false);
  }
});

test("a new question that is still unadmitted keeps its ID and original submission budget", async t => {
  confirmTabUser("student","session");
  let now=1000;
  t.mock.method(Date,"now",()=>now);
  t.mock.method(globalThis,"setTimeout",(callback,ms)=>{now+=ms;queueMicrotask(callback);});
  const attempts=[],notices=[];
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    attempts.push(options.body);
    return Response.json({code:"queue_full",saved:false},{status:429,headers:{"Retry-After":"2"}});
  });
  const options={method:"POST",body:'{"id":"same"}',headers:{"X-Notebook-User":"student"}};
  const result=await requestJSON("/api/questions",options,3500,{queueBudget:90000,onQueueWait:m=>notices.push(m)});
  assert.deepEqual(attempts,[options.body,options.body]);
  assert.deepEqual(notices,["正在等待提交，有空位后会自动再试。"]);
  assert.equal(result.data.saved,false);
  assert.match(result.data.error,/暂未提交/);
});

test("practice failures explain next steps without showing raw model or private material", () => {
  assert.match(practiceFailure("模型返回格式不符合要求，请检查模型能力或重试。"), /JSON/);
  assert.match(practiceFailure("这道练习只换了表面条件"), /太相似/);
  assert.match(practiceFailure("模型服务的凭据或访问权限不可用"), /权限/);
  assert.match(practiceFailure("额度不足"), /稍后/);
  assert.match(practiceFailure("当前为离线模式"), /启用/);
  assert.equal(practiceFailure("<private>"), practiceFailure(undefined));
  assert.doesNotMatch(practiceFailure("格式 <private>"), /private/);
});
