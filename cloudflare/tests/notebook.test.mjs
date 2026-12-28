import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { NotebookStore, derivedId } from "../src/notebook.js";
import { makeSqlStorage } from "./sql-storage.mjs";

const answer = text => ({answer:text,steps:[],tip:""});
const item = (id, extras={}) => ({id,question:"合成题",created:100,known:false,events:[],...extras});
const jpeg = i => new Uint8Array([255,216,255,i]);

function fixture(t) {
  const storage=makeSqlStorage();
  t.after(()=>storage.close());
  const store=new NotebookStore(storage);
  for(const user of ["a","b"]) store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",user,user,user);
  return store;
}

test("only the owner can confirm a settled pending turn; repeated submission collects once and stage edits compare the current stage", t => {
  const s = fixture(t), rid = randomUUID(), eid = randomUUID(), original = item(rid);
  s.put("a", rid, {...original,confirmableTurns:[""]});
  assert.equal(s.list("a")[0].confirmableTurns, undefined);
  assert.throws(() => s.confirm("a",rid,{turn:""}), {status:409});
  s.sql.exec("UPDATE record_intents SET kind='chat',due=NULL WHERE uid='a' AND rid=?", rid);
  assert.throws(() => s.confirm("a",rid,{turn:""}), {status:409});
  const turn = {id:eid,mode:"followup",message:"本轮合成追问。",reply:answer("合成回答。")};
  s.put("a",rid,{...original,events:[turn]});
  s.sql.exec("UPDATE record_intents SET due=NULL WHERE uid='a' AND rid=? AND eid=?",rid,eid);
  assert.deepEqual(s.list("a")[0].confirmableTurns, [eid]);
  assert.throws(() => s.confirm("b",rid,{turn:eid}), {status:404});
  s.confirm("a",rid,{turn:eid}); s.confirm("a",rid,{turn:eid});
  assert.equal(s.list("a").length,2);
  const cid = derivedId("a",rid,eid);
  assert.equal(s.kind("a",rid),"chat"); assert.equal(s.kind("a",cid),"question");
  s.setLabels("a",cid,{subject:"数学",stage:"不确定",grade:"",stageBasis:"undetermined"});
  s.confirm("a",cid,{stage:"高中",expectedStage:"不确定"});
  s.confirm("a",cid,{stage:"高中",expectedStage:"不确定"});
  assert.throws(() => s.confirm("a",cid,{stage:"小学",expectedStage:"不确定"}), {status:409});
  s.setLabels("a",cid,{subject:"数学",stage:"初中",grade:"初一",stageBasis:"source_image",stageQuote:"八年级数学卷",stageImage:2});
  assert.deepEqual(s.get("a",cid).classification,{subject:"数学",stage:"高中",grade:"",stageBasis:"confirmed"});
  const pending = randomUUID();
  s.put("a",pending,item(pending));
  s.sql.exec("UPDATE record_intents SET due=NULL WHERE uid='a' AND rid=?",pending);
  assert.deepEqual(s.list("a").find(r => r.id === pending).confirmableTurns,[""]);
  s.confirm("a",pending,{turn:""});
  assert.equal(s.kind("a",pending),"question");
});

test("upgraded notebooks keep reference keys private across retries, account boundaries and restore", t => {
  const before = fixture(t), rid = randomUUID(), pid = randomUUID(), gid = randomUUID();
  before.put("a", rid, item(rid));
  before.put("b", rid, item(rid));
  before.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid='a' AND rid=?", rid);
  before.sql.exec("DROP TABLE practice_references");
  const store = new NotebookStore(before.storage);
  const turn = {id:gid, mode:"grade", message:"我的解法", practiceId:pid};
  store.put("a", rid, item(rid, {events:[{id:pid, mode:"practice"}, turn]}));
  store.put("a", rid, item(rid, {events:[{...turn, practiceId:randomUUID(), reveal:true}]}));
  assert.deepEqual(store.get("a", rid).events[1], {...turn,assisted:false});
  for (const field of ["practiceId", "relatedPractice"]) {
    assert.throws(() => store.put("a", rid, item(rid, {events:[{id:randomUUID(), mode:"practice", [field]:pid}]})), /返回原题/);
  }
  assert.equal(store.get("a", rid).events.length, 2);
  const reference = {question:"练习题面", referenceAnswer:"私有答案", gradingCriteria:"私有评分依据"};
  assert.throws(() => store.saveAnswer("a", rid, pid, answer("另一题"), "", reference));
  assert.equal(store.get("a", rid).events[0].reply, undefined);
  assert.equal(store.saveAnswer("a", rid, pid, answer(reference.question), "", reference), true);
  assert.equal(store.saveAnswer("a", rid, pid, answer("迟到的另一题"), "", reference), true);
  assert.deepEqual({...store.practiceReference("a", rid, pid, reference.question)},
    {referenceAnswer:reference.referenceAnswer, gradingCriteria:reference.gradingCriteria});
  assert.equal(store.practiceReference("a", rid, pid, "另一题"), null);
  assert.equal(store.practiceReference("b", rid, pid, reference.question), null);
  assert.doesNotMatch(JSON.stringify(store.list("a")), /私有/);
  store.remove("a", rid);
  assert.equal(store.practiceReference("a", rid, pid, reference.question), null);
  assert.doesNotMatch(JSON.stringify(store.trash("a")), /私有/);
  assert.equal(store.restore("a", rid), true);
  assert.equal(store.practiceReference("a", rid, pid, reference.question).referenceAnswer, reference.referenceAnswer);
});

test("stale snapshots preserve the original question, uploaded images, answers, server-owned labels and the read marker",t=>{
  const s=fixture(t), rid=randomUUID(), first=randomUUID(), second=randomUUID(), eid=randomUUID();
  assert.equal(s.putPicture("a",first,jpeg(1)),true);
  assert.equal(s.putPicture("a",first,jpeg(1)),false);
  s.putPicture("a",second,jpeg(2));
  s.putPicture("b",first,jpeg(3));
  const original=item(rid,{imageId:first,events:[{id:eid,mode:"solve",created:101,recentRequestedAt:102}]});
  assert.equal(s.put("a",rid,original),true);
  assert.equal(s.put("a",rid,original),false);
  s.put("b",rid,item(rid,{question:"另一账号",imageIds:[first]}));
  assert.equal(s.kind("a",rid),"pending");
  assert.throws(()=>s.put("a",rid,{...original,events:[{id:randomUUID(),mode:"practice"}]}));
  s.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid='a' AND rid=? AND eid=''",rid);
  s.setLabels("a",rid,{subject:"数学",stage:"高中",stageBasis:"confirmed",grade:"高一"});
  s.setLabels("a",rid,{subject:"数学",stage:"初中",grade:"高一"});
  assert.equal(s.get("a",rid).classification.grade,"高一");
  s.setLabels("a",rid,{subject:"数学",stage:"初中",grade:"初一"});
  assert.deepEqual(s.get("a",rid).classification,{subject:"数学",stage:"高中",grade:"",stageBasis:"confirmed"});
  assert.equal(s.saveAnswer("a",rid,eid,answer("真实保存的结果")),true);
  assert.equal(s.read("a",rid,eid),true);
  const follow=randomUUID();
  const separateUpload={...original};
  delete separateUpload.imageId;
  s.put("a",rid,{...separateUpload,imageIds:[second],known:true,knownUpdated:200,events:[
    {id:follow,mode:"followup",message:"合成追问",stepSource:{eventId:eid,quote:"结果"}}],
    notebookKind:"chat",classification:{stage:"小学"},question:"旧窗口误覆盖"});
  const current=s.get("a",rid);
  assert.equal(current.question,original.question);
  assert.deepEqual(current.imageIds,[first,second]);
  assert.equal(current.events[0].reply.answer,"真实保存的结果");
  assert.equal(current.events[0].recentRead,true);
  assert.equal(current.events[1].stepSource.eventId,eid);
  assert.equal(current.classification.stage,"高中");
  s.put("a",rid,original);
  assert.equal(s.get("a",rid).known,true);
  assert.deepEqual([...s.picture("a",first)],[...jpeg(1)]);
  assert.deepEqual([...s.picture("b",first)],[...jpeg(3)]);
  assert.equal(s.picture("b",second),null);
  assert.throws(()=>s.removePicture("a",first));
  const revision=s.revision("a");
  assert.throws(()=>s.put("a",rid,{...current,imageIds:[...current.imageIds,randomUUID()]}));
  assert.equal(s.revision("a"),revision);
});

test("trash preserves shared pictures and queue history, rejects stale writes and restores idempotently",t=>{
  const s=fixture(t), rid=randomUUID(), sibling=randomUUID(), pid=randomUUID(), orphan=randomUUID();
  s.putPicture("a",pid,jpeg(1));
  s.put("a",rid,item(rid,{imageIds:[pid],known:true}));
  s.put("a",sibling,item(sibling,{imageIds:[pid]}));
  s.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid='a' AND rid=?",rid);
  s.sql.exec("UPDATE classification_jobs SET due=123,failures=2 WHERE uid='a' AND rid=?",rid);
  s.remove("a",rid);s.remove("a",rid);
  s.remove("a",orphan);
  assert.deepEqual(s.trash("a").map(r=>[r.id,r.imageCount,r.known]),[[rid,1,true]]);
  assert.equal(s.trash("b").length,0);
  assert.equal(s.restore("b",rid),false);
  assert.equal(s.restore("a",orphan),false);
  assert.throws(()=>s.put("a",rid,item(rid)));
  assert.deepEqual([...s.picture("a",pid)],[...jpeg(1)]);
  assert.equal(s.restore("a",rid),true);
  const revision=s.revision("a");
  assert.equal(s.restore("a",rid),true);
  assert.equal(s.revision("a"),revision);
  assert.equal(s.kind("a",rid),"question");
  assert.equal(s.one("SELECT failures FROM classification_jobs WHERE uid='a' AND rid=?",rid).failures,2);
});

test("a question arising in a chat can receive its answer after parent removal and reconnect on restore",t=>{
  // The shipped Python UUIDv5 includes the same ensure_ascii JSON tuple, including surrogate pairs.
  assert.equal(derivedId("a","study-rid","é问题😀"),"a8d72789-4042-5b8d-9e37-c687e607880b");
  const s=fixture(t), rid=randomUUID(), eid=randomUUID();
  s.put("a",rid,item(rid));
  s.sql.exec("UPDATE record_intents SET kind='chat',due=NULL WHERE uid='a' AND rid=?",rid);
  const turn={id:eid,mode:"followup",created:120,message:"四加五等于几？"};
  s.put("a",rid,item(rid,{events:[turn]}));
  s.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid='a' AND rid=? AND eid=?",rid,eid);
  s.storage.transactionSync(()=>s.linkQuestion("a",rid,eid));
  const child=derivedId("a",rid,eid);
  assert.equal(s.get("a",child).sourceReplyPending,true);
  assert.equal(s.list("a").find(r=>r.id===rid).intentPending,true);
  s.remove("a",rid);
  assert.equal(s.get("a",child).sourceReplyPending,undefined);
  assert.equal(s.saveAnswer("a",rid,eid,answer("九")),true);
  assert.equal(s.get("a",child).events[0].reply.answer,"九");
  assert.equal(s.restore("a",rid),true);
  assert.equal(s.get("a",rid).events[0].reply.answer,"九");
  assert.equal(s.get("b",child),null);
});
