import test from "node:test";
import assert from "node:assert/strict";
import { NotebookStore, derivedId } from "../src/notebook.js";
import { OperationMetrics, operationReport, turnRef } from "../src/operation-metrics.js";
import { administrate } from "../src/administration.js";
import { makeSqlStorage } from "./sql-storage.mjs";

test("weekly acceptance cohorts distinguish final failure, manual recovery, client signals and blind dates", t => {
  const storage = makeSqlStorage();
  t.after(() => storage.close());
  const store = new NotebookStore(storage);
  assert.deepEqual(operationReport(store,"current"),{available:false});
  const metrics = new OperationMetrics(store), now = Date.now()+10;
  const recordId = crypto.randomUUID(), eventId = crypto.randomUUID(), uid = crypto.randomUUID();
  const ref = turnRef(uid,recordId,eventId), signal = name => metrics.feedback(uid,{recordId,eventId,signal:name});
  metrics.accept("old","practice_generated",now-9*86400000);
  metrics.accept(ref,"followup",now-100);
  metrics.retry(ref,{modelCategory:"rate_limit"});
  metrics.finish(ref,true,{modelCategory:"authentication"});
  signal("error_visible"); signal("error_visible"); signal("answer_visible");
  assert.equal(operationReport(store,"current",now).groups[0].answerVisible,0);
  signal("manual_retry"); signal("manual_retry"); metrics.accept(ref,"followup"); metrics.finish(ref,false);
  metrics.feedback("wrong-account",{recordId,eventId,signal:"manual_retry"});
  assert.throws(() => signal("unsupported"));
  metrics.confirmedWrite("record_save",[uid,recordId,"initial"],false,true);
  metrics.confirmedWrite("record_save",[uid,recordId,"initial"],true,false);
  metrics.confirmedWrite("record_save",[uid,recordId,"made-up"],true,false);
  metrics.confirmedWrite("picture_upload",[uid,"image"],false,true);
  metrics.confirmedWrite("picture_upload",[uid,"image"],true,false);
  metrics.confirmedWrite("picture_upload",[uid,"predates-telemetry"],true,false);
  const data = operationReport(store,"current",now+50);
  const follow = data.groups.find(row => row.action === "followup");
  assert.equal(follow.successful,1); assert.equal(follow.accepted,1); assert.equal(follow.recovered,0);
  assert.equal(follow.errorVisible,1); assert.equal(follow.manualRetry,1);
  assert.equal(data.administratorIncidents[0].reason,"authentication");
  for(const action of ["picture_upload","record_save"]){
    const row=data.groups.find(group=>group.action===action);
    assert.equal(row.accepted,1); assert.equal(row.retried,1); assert.equal(row.recovered,1);
  }
  assert.equal(operationReport(store,"previous",now).groups[0].unfinished,1);
  assert.equal(data.completeCoverage,false);
  assert.throws(()=>administrate(store,{command:"operation-report",period:"arbitrary"}));
  assert.equal(administrate(store,{command:"operation-report",period:"current"}).available,true);
  assert(!JSON.stringify(data).includes(uid));
});

test("reading a collected answer credits its source once; independent solves and retry clicks stay local", t => {
  const storage = makeSqlStorage();
  t.after(() => storage.close());
  const store = new NotebookStore(storage), metrics = new OperationMetrics(store);
  const uid = crypto.randomUUID(), other = crypto.randomUUID(), rid = crypto.randomUUID(), eid = crypto.randomUUID();
  for (const id of [uid, other]) {
    store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",id,id,id);
  }
  const reply = {answer:"合成解答",steps:[],tip:""};
  store.put(uid,rid,{id:rid,question:"合成聊天",known:false,created:100,
    events:[{id:eid,mode:"followup",message:"合成追问",reply}]});
  store.linkQuestion(uid,rid,eid);
  const child = store.get(uid,derivedId(uid,rid,eid)), solve = child.events[0];
  const sourceRef = turnRef(uid,rid,eid), directRef = turnRef(uid,child.id,solve.id);
  const feedback = (account, signal) => metrics.feedback(account,{recordId:child.id,eventId:solve.id,signal});
  const seen = ref => store.one("SELECT answer_visible,manual_retry FROM operation_metrics WHERE ref=?",ref);
  metrics.accept(sourceRef,"followup");
  metrics.finish(sourceRef,false);
  feedback(other,"answer_visible");
  feedback(uid,"manual_retry");
  assert.deepEqual({...seen(sourceRef)}, {answer_visible:0,manual_retry:0});
  feedback(uid,"answer_visible");
  metrics.feedback(uid,{recordId:rid,eventId:eid,signal:"answer_visible"});
  assert.deepEqual({...seen(sourceRef)}, {answer_visible:1,manual_retry:0});
  assert.equal(seen(directRef), null);
  const independent = crypto.randomUUID(), independentRef = turnRef(uid,independent,independent);
  metrics.accept(independentRef,"solve");
  metrics.finish(independentRef,false);
  metrics.feedback(uid,{recordId:independent,eventId:independent,signal:"answer_visible"});
  assert.deepEqual({...seen(independentRef)}, {answer_visible:1,manual_retry:0});

  // A separate accepted attempt on the same notebook solve takes precedence, even when pending.
  store.sql.exec("UPDATE operation_metrics SET answer_visible=0 WHERE ref=?",sourceRef);
  solve.reply = {...reply,answer:"独立回复"};
  store.updateBody(uid,child);
  feedback(uid,"answer_visible");
  assert.equal(seen(sourceRef).answer_visible,0);
  solve.reply = reply;
  store.updateBody(uid,child);
  metrics.accept(directRef,"solve");
  feedback(uid,"answer_visible");
  feedback(uid,"manual_retry");
  assert.deepEqual({...seen(sourceRef)}, {answer_visible:0,manual_retry:0});
  assert.deepEqual({...seen(directRef)}, {answer_visible:0,manual_retry:1});
  metrics.finish(directRef,false);
  feedback(uid,"answer_visible");
  assert.deepEqual({...seen(directRef)}, {answer_visible:1,manual_retry:1});
});

test("weekly rankings count distinct operations and failures independently; durable administrator alerts are bounded", async t => {
  const storage = makeSqlStorage();
  t.after(() => storage.close());
  const store = new NotebookStore(storage);
  const metric = new OperationMetrics(store);
  const warnings = [];
  t.mock.method(console, "warn", row => warnings.push(row));
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const ref of ["one","two","three"]) metric.accept(ref,"solve");
  metric.retry("one",{modelCategory:"rate_limit"});
  metric.retry("two",{modelCategory:"rate_limit"});
  for(let i=0;i<3;i++) metric.retry("three",{modelCategory:"quota"});
  assert.throws(() => storage.transactionSync(() => {
    metric.retry("two",{modelCategory:"not_configured"});
    throw new Error("synthetic rollback");
  }));
  await Promise.resolve();
  assert.deepEqual(warnings,[{message:"huihui.administrator_incident",reason:"quota",suppressionMinutes:60}]);
  const reopened = new OperationMetrics(store);
  reopened.retry("two",{modelCategory:"quota"});
  reopened.retry("two",{modelCategory:"authentication"});
  await Promise.resolve();
  assert.deepEqual(warnings.map(row=>row.reason),["quota","authentication"]);
  Date.now.mock.mockImplementation(() => now + 3600000);
  reopened.retry("three",{modelCategory:"quota"});
  await Promise.resolve();
  assert.deepEqual(warnings.map(row=>row.reason),["quota","authentication","quota"]);
  // Three distinct operations for rate limiting vs. more failures for quota in two operations.
  reopened.retry("three",{modelCategory:"rate_limit"});
  const report = operationReport(store,"current",Date.now()+1);
  assert.equal(report.causes[0].reason,"rate_limit");
  assert.equal(report.causesByFailedAttempts[0].reason,"quota");
  assert.equal(report.causesByFailedAttempts[0].failedAttempts,5);
});

test("meter counts replays once for cost, separates unknown usage and never retains untrusted response text", t => {
  const storage = makeSqlStorage();
  t.after(() => storage.close());
  const store = new NotebookStore(storage), metrics = new OperationMetrics(store, "candidate");
  const pricing = JSON.stringify({synthetic:{input:10,cached:2,output:20}});
  const meter = metrics.meter({MODEL_USD_PER_MILLION:pricing}, "opaque", "intake");
  const call = {at:Date.now(),elapsed:15,model:"synthetic",responseId:"private-provider-id",status:200,pages:1,
    usage:{input_tokens:20,input_tokens_details:{cached_tokens:10},output_tokens:4,text:"private question"}};
  meter.measure(call);
  meter.measure(call);
  meter.measure({...call,responseId:null,usage:null,status:503});
  metrics.accept("pending","intake");
  metrics.closeOrphans("intake");
  metrics.accept("undecided","intake");
  metrics.awaitConfirmation("undecided");
  const {usage:[row],background} = operationReport(store,"current",Date.now()+20);
  assert.deepEqual([row.calls,row.replayed,row.pages,row.failed,row.inputTokens,row.cachedTokens,row.outputTokens,
    row.missingUsage,row.unpriced,row.estimatedUsd],[3,1,3,1,20,10,4,1,1,0.0002]);
  assert.deepEqual(background.map(g=>g.state),["cancelled","confirmation"]);
  assert.doesNotMatch(JSON.stringify(store.sql.exec("SELECT * FROM model_calls").toArray()),/private/);
});
