import assert from "node:assert/strict";
import {createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID} from "node:crypto";
import {test} from "node:test";
import {Auth} from "../src/auth.js";
import {Batches} from "../src/batches.js";
import {handleMigration} from "../src/migrate.js";
import {NotebookStore} from "../src/notebook.js";
import {notebookSchemaId} from "../src/schema.js";
import {makeSqlStorage} from "./sql-storage.mjs";

function fixture(t) {
  const storage = makeSqlStorage();
  t.after(() => storage.close());
  const store = new NotebookStore(storage), auth = new Auth(storage);
  const until = new Date(Date.now() + 3600_000).toISOString();
  const env = {MIGRATION_SCOPE:"synthetic", MIGRATION_KEY:randomBytes(32).toString("base64url"),
    MIGRATION_UNTIL:until, ADMIN_KEY:randomBytes(32).toString("base64url"), ADMIN_UNTIL:until};
  const active = () => store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-01-01')");
  async function send(fields, options={}) {
    const body = JSON.stringify({action:"admin", id:randomUUID(), schema:notebookSchemaId, ...fields});
    const nonce = options.nonce || randomBytes(16).toString("hex"), stamp = String(Math.floor(Date.now()/1000));
    const transfer = options.role === "transfer", key = options.key ?? (transfer ? env.MIGRATION_KEY : env.ADMIN_KEY);
    const scope = options.scope ?? (transfer ? env.MIGRATION_SCOPE : env.MIGRATION_SCOPE + ".admin");
    const input = ["huihui-transfer/1", scope, stamp, nonce, createHash("sha256").update(body).digest("hex")].join("\n");
    const signature = createHmac("sha256", Buffer.from(key, "base64url")).update(input).digest("hex");
    const res = await handleMigration(store, env, new Request("http://fixture/v1/transfer", {method:"POST", body,
      headers:{"Content-Type":"application/json", "X-Huihui-Nonce":nonce, "X-Huihui-Time":stamp, "X-Huihui-Signature":signature}}));
    return {status:res.status, data:await res.json()};
  }
  const ok = async (fields, options) => {
    const {status, data} = await send(fields, options);
    assert.equal(status, 200, data.error);
    return data;
  };
  return {storage, store, auth, env, active, send, ok};
}

function credential(password) {
  const salt = randomBytes(16);
  return {salt:salt.toString("base64"), verifier:pbkdf2Sync(password, salt, 600_000, 32, "sha256").toString("base64")};
}

test("private admin signatures are separate from transfers, expire, and respect initial admission and freezes", async t => {
  const f = fixture(t);
  const query = {command:"list"}, nonce = randomBytes(16).toString("hex");
  assert.equal((await f.send(query)).status, 409);
  f.active();
  assert.deepEqual(await f.ok(query, {nonce}), {accounts:[]});
  assert.equal((await f.send(query, {nonce})).status, 409);
  assert.equal((await f.send(query, {role:"transfer"})).status, 403);
  assert.equal((await f.send({action:"status"})).status, 403);
  assert.equal((await f.send(query, {scope:"another.admin"})).status, 403);
  assert.equal((await f.send(query, {scope:"synthetic.admin", key:f.env.MIGRATION_KEY})).status, 403);
  assert.equal((await f.send({...query, password:"forbidden-field"})).status, 400);
  await f.ok({action:"freeze"}, {role:"transfer"});
  assert.equal((await f.send(query)).status, 409);
  f.env.ADMIN_UNTIL = new Date(Date.now() - 1000).toISOString();
  assert.equal((await f.send(query)).status, 403);
  f.env.MIGRATION_UNTIL = f.env.ADMIN_UNTIL;
  assert.equal((await f.send(query)).status, 404);
});

test("changes bind the account ID, expected name and revision, revoke only its sessions, and survive a lost acknowledgement", async t => {
  const f = fixture(t);
  f.active();
  const initial = randomBytes(22).toString("base64url"), updated = randomBytes(23).toString("base64url");
  const id = randomUUID(), peer = randomUUID(), target = {uid:id, username:"Straße"};
  const add = {command:"add", id, ...target, lookup:"strasse", ...credential(initial)};
  const first = await f.ok(add);
  assert.deepEqual(await f.ok(add), first);
  assert.equal((await f.send({...add, verifier:credential(updated).verifier})).status, 409);
  await f.ok({command:"add", id:peer, uid:peer, username:"Peer", lookup:"peer", ...credential(initial)});
  const list = (await f.ok({command:"list"})).accounts;
  assert.equal(list.length, 2);
  assert.deepEqual(Object.keys(list[0]).sort(), ["enabled","revision","uid","username"]);
  const tokens = await Promise.all([["STRASSE",initial], ["peer",initial]].map(([username,pw]) => f.auth.login(username,pw,"192.0.2.1",null)));
  const reset = {command:"passwd", id:randomUUID(), ...target, revision:first.revision, ...credential(updated)};
  assert.equal((await f.send({...reset, username:"Peer"})).status, 404);
  assert.equal((await f.send({...reset, revision:"wrong"})).status, 409);
  const changed = await f.ok(reset);
  assert.equal(changed.revoked, 1);
  assert.equal((await f.auth.session(tokens[0].token)).userId, null);
  assert.equal((await f.auth.session(tokens[1].token)).userId, peer);
  await assert.rejects(f.auth.login("strasse",initial,"192.0.2.2",null), e=>e.status===401);
  const newer = await f.auth.login("strasse",updated,"192.0.2.2",null);
  assert.deepEqual(await f.ok(reset), changed);
  assert.equal((await f.auth.session(newer.token)).userId, id);
  assert.equal((await f.send({...reset, ...credential(updated)})).status, 409);
  const disabled = await f.ok({command:"disable", ...target, revision:changed.revision});
  assert.equal(disabled.enabled, false);
  assert.equal((await f.auth.session(newer.token)).userId, null);
  await assert.rejects(f.auth.login("strasse",updated,"192.0.2.3",null), e=>e.status===401);
  const enabled = await f.ok({command:"enable", ...target, revision:disabled.revision});
  assert.equal(enabled.enabled, true);
  assert.notEqual(enabled.revision, changed.revision);
  assert.equal((await f.auth.session(newer.token)).userId, null);
  assert.equal((await f.send({command:"revoke", ...target, revision:changed.revision})).status, 409);
  const last = await f.auth.login("strasse",updated,"192.0.2.3",null);
  assert.equal((await f.ok({command:"revoke", ...target, revision:enabled.revision})).revoked, 1);
  assert.equal((await f.auth.session(last.token)).userId, null);
  assert.equal((await f.auth.session(tokens[1].token)).userId, peer);
  const receipts = JSON.stringify([...f.storage.sql.exec("SELECT value FROM huihui_store_meta WHERE name GLOB 'admin-operation:*'")]);
  for (const secret of [initial, updated, add.salt, add.verifier, reset.salt, reset.verifier]) assert.ok(!receipts.includes(secret));
});

test("a stage correction is atomic across exact question IDs, survives reclassification and preserves long records", async t => {
  const f = fixture(t); f.active();
  const owner = {uid:randomUUID(), username:"Owner"}, peer = {uid:randomUUID(), username:"Peer"};
  for (const target of [owner,peer]) await f.ok({command:"add", id:target.uid, ...target,
    lookup:target.username.toLowerCase(), salt:randomBytes(16).toString("base64"), verifier:randomBytes(32).toString("base64")});
  const labels = {subject:"数学", track:"常规", stage:"初中", grade:"初二", topics:["因式分解"], studyNote:"合成提示"};
  const longAnswer = "合成自测".repeat(175_000);
  for (const [student,rid] of [[owner,"a"],[owner,"b"],[owner,"c"],[peer,"a"]]) {
    f.store.put(student.uid,rid,{id:rid, question:"孤立例题", events:[], created:5, known:false});
    if (rid === "b") {
      const item = f.store.get(student.uid,rid);
      item.recognizedQuestion=longAnswer;
      f.store.updateBody(student.uid,item);
    }
    f.store.setLabels(student.uid,rid,labels);
  }
  const records = ["a","b"], inspect = await f.ok({command:"stages", ...owner, records});
  assert.deepEqual(inspect.stages, {a:"初中", b:"初中"});
  assert.ok(!JSON.stringify(inspect).includes("孤立例题"));
  const change = {id:randomUUID(), command:"set-stage", ...owner, records, stage:"高中",
    revision:inspect.revision, expectedStages:inspect.stages};
  assert.equal((await f.send({...change, expectedStages:{a:"初中",b:"高中"}})).status, 409);
  assert.deepEqual(f.store.get(owner.uid,"a").classification, labels);
  assert.equal((await f.send({...change, records:["a","missing"], expectedStages:{a:"初中",missing:"初中"}})).status, 404);
  const receipt = await f.ok(change);
  assert.equal(receipt.updated, 2);
  assert.deepEqual(await f.ok(change), receipt);
  for (const rid of records) assert.deepEqual(f.store.get(owner.uid,rid).classification, {...labels, stage:"高中",grade:"",stageBasis:"confirmed"});
  assert.equal(f.store.get(owner.uid,"b").recognizedQuestion, longAnswer);
  f.store.setLabels(owner.uid,"a",{...labels, grade:"初三"});
  assert.equal(f.store.get(owner.uid,"a").classification.stage,"高中");
  assert.deepEqual(f.store.get(peer.uid,"a").classification,labels);
  assert.deepEqual(f.store.get(owner.uid,"c").classification,labels);
  const newest = await f.ok({command:"stages", ...owner, records:["a"]});
  assert.equal((await f.ok({...change,id:randomUUID(),records:["a"],stage:"初中",expectedStages:newest.stages})).updated,1);
});

test("private original-question repair checks both old texts and every original photo before publishing the complete selection",async t=>{
  const f=fixture(t);f.active();
  const owner={uid:randomUUID(),username:"Synthetic"}, batchId=randomUUID();
  const revision=(await f.ok({command:"add",...owner,id:owner.uid,lookup:"synthetic",
    salt:randomBytes(16).toString("base64"),verifier:randomBytes(32).toString("base64")})).revision;
  const sha=v=>createHash("sha256").update(v).digest("hex");
  const photos=[1,2].map(n=>{
    const pictureId=randomUUID(), jpeg=Uint8Array.from([255,216,255,n]);
    f.store.putPicture(owner.uid,pictureId,jpeg);
    return {page:n,pictureId,sha256:sha(jpeg)};
  });
  const items=[],originals=[];
  const plans=[1,2,3].map(n=>{
    const itemId=randomUUID(), recordId=randomUUID(),number=String(n),page=2;
    const q="旧版本批注 "+n, note="保存在题本中的历史文本 "+n;
    items.push({id:itemId,number,page,recordId,question:q,status:"wrong",studentAnswer:"合成作答",feedback:"合成反馈",
      box:[0.1,0.2,0.4,0.5],inkPage:2,corrections:[{feedback:"合成订正"}]});
    const record={id:recordId,question:note,created:120,known:true,knownUpdated:140,imageIds:[photos[1].pictureId],
      batchSource:{id:batchId,itemId,number,page,kind:"exam",title:"合成原卷"},
      classification:{subject:"数学",stage:"初中"},events:[{id:recordId,mode:"solve",created:120,reply:{
        answer:n===1?"合成答案".repeat(180_000):"合成答案",steps:[],tip:""}}]};
    f.store.mergeRecord(owner.uid,recordId,record);
    f.store.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=''",owner.uid,recordId);
    originals.push(record);
    return {itemId,recordId,number,page,expectedItemSha256:sha(q),expectedRecordSha256:sha(note),
      question:"合成原题第"+n+"问，照录 2/6。\nA. 1/3　B. 1/6",sourcePages:photos};
  });
  const batch={id:batchId,title:"合成原卷",kind:"exam",status:"ready",created:3,items,pages:photos.map(({pictureId})=>({pictureId})),
    pagesCompleted:2,_receipts:{prior:"保留"},reviewTiming:{startedAt:3,completedAt:999}};
  f.store.sql.exec("INSERT INTO study_batches(uid,id,body) VALUES(?,?,?)",owner.uid,batchId,JSON.stringify(batch));
  for (const proof of photos) f.store.sql.exec("INSERT INTO study_batch_pictures(uid,bid,pid) VALUES(?,?,?)",owner.uid,batchId,proof.pictureId);
  f.store.sql.exec("CREATE TABLE learning_jobs(uid TEXT,rid TEXT,source_rid TEXT,state TEXT)");
  const selected=plans.slice(0,2).sort((a,b)=>a.itemId.localeCompare(b.itemId));
  const operation={command:"repair-batch-questions",...owner,revision,id:randomUUID(),batchId,items:selected,dryRun:false};
  const version=()=>f.store.one("SELECT version FROM notebook_versions WHERE uid=?",owner.uid).version;
  const body=()=>JSON.parse(f.store.one("SELECT body FROM study_batches WHERE uid=? AND id=?",owner.uid,batchId).body);
  const before=version(), fail=async(change,code=409)=>assert.equal((await f.send({...operation,...change})).status,code);
  await fail({username:"Other"},404);
  await fail({uid:randomUUID()},404);
  await fail({items:[selected[0],selected[0]]},400);
  await fail({items:[{...selected[0],page:1}]});
  await fail({items:[{...selected[0],recordId:plans[2].recordId}]});
  await fail({revision:"outdated"});
  await fail({items:[{...selected[0],sourcePages:[{...photos[0],pictureId:photos[1].pictureId},photos[1]]}]});
  await fail({items:[{...selected[0],sourcePages:[{...photos[0],sha256:"0".repeat(64)},photos[1]]}]});
  await fail({items:[selected[0],{...selected[1],expectedRecordSha256:"0".repeat(64)}]});
  await fail({items:[selected[0],{...selected[1],expectedItemSha256:"0".repeat(64)}]});
  f.store.sql.exec("INSERT INTO learning_jobs VALUES(?,?,?,'running')",owner.uid,"child",selected[1].recordId);
  await fail({});f.store.sql.exec("DELETE FROM learning_jobs");
  f.store.sql.exec("UPDATE study_batches SET body=json_set(body,'$.status','queued')");await fail({});
  f.store.sql.exec("UPDATE study_batches SET body=json_set(body,'$.status','ready')");
  const read=await f.ok({...operation,dryRun:true});
  assert.deepEqual(read,{...owner,batchId,dryRun:true,checked:2,updated:0});
  assert.equal(version(),before);assert.deepEqual(body(),batch);
  for (const saved of originals) assert.equal(sha(f.store.get(owner.uid,saved.id).question),sha(saved.question));
  assert.equal((await f.send(operation,{role:"transfer"})).status,403);
  const receipt=await f.ok(operation);
  assert.equal(receipt.updated,2);assert.equal(version(),before+2);
  assert.deepEqual(await f.ok({...operation,items:[...selected].reverse()}),receipt);
  assert.equal(version(),before+2);
  await fail({items:[{...selected[0],question:"与原操作不符"}]});
  const repaired=body();
  for (const [i,p] of plans.entries()) {
    const updated=f.store.get(owner.uid,p.recordId),finding=repaired.items[i];
    if (i===2) {assert.deepEqual(updated,originals[i]);assert.deepEqual(finding,items[i]);continue;}
    assert.deepEqual(finding,{...items[i],question:p.question,sourcePages:[1,2]});
    const source={...originals[i].batchSource,sourcePages:[1,2],pictureId:photos[1].pictureId};
    assert.deepEqual(updated,{...originals[i],question:p.question,batchSource:source});
  }
  assert.deepEqual({...repaired,items:batch.items},batch);
  const audit=f.store.one("SELECT value FROM huihui_store_meta WHERE name=?","admin-operation:"+operation.id).value;
  const parsed=JSON.parse(audit);assert.deepEqual(Object.keys(parsed).sort(),["fingerprint","result"]);
  assert.deepEqual(parsed.result,receipt);
  for (const p of selected) for(const secret of [p.question,p.expectedItemSha256,p.expectedRecordSha256,p.itemId,p.recordId]) assert.ok(!audit.includes(secret));
});

test("reviewed photo cleanup pins both hashes and can only update one independent saved OCR field", async t => {
  const f = fixture(t);
  f.active();
  const owner = {uid:randomUUID(), username:"photo-student"};
  const {revision} = await f.ok({command:"add", id:owner.uid, ...owner, lookup:owner.username,
    salt:randomBytes(16).toString("base64"), verifier:randomBytes(32).toString("base64")});
  const sha = v => createHash("sha256").update(v).digest("hex");
  const before = "13. 已知 6/12，求 ★ + 1。\nA. 0.40　B. 3/4", after = before.slice(4);
  const recordId = randomUUID(), pid = randomUUID();
  f.store.putPicture(owner.uid, pid, Uint8Array.from([255,216,255,1]));
  const old = {id:recordId, created:1, known:true, knownUpdated:2, imageIds:[pid],
    question:"学生原话", recognizedQuestion:before, classification:{subject:"数学",stage:"高中"},
    events:[{id:randomUUID(),mode:"solve",created:1,reply:{answer:"合成答案".repeat(180_000),steps:[],tip:""}}]};
  f.store.mergeRecord(owner.uid, recordId, old);
  // Put the historical spelling back exactly, independently of the new capture rules.
  f.store.updateBody(owner.uid, old);
  const setKind = (kind) => f.store.sql.exec("UPDATE record_intents SET kind=? WHERE uid=? AND rid=? AND eid=''", kind, owner.uid, recordId);
  setKind("question");
  const op = {id:randomUUID(),command:"clean-photo-question",...owner,revision,recordId,
    beforeSha256:sha(before),afterSha256:sha(after),dryRun:false};
  assert.equal((await f.send({...op,uid:randomUUID()})).status,404);
  assert.equal((await f.send({...op,recordId:randomUUID()})).status,409);
  assert.equal((await f.send({...op,dryRun:true,beforeSha256:sha("旧版本")})).status,409);
  assert.equal((await f.send({...op,afterSha256:sha("额外改动")})).status,409);
  assert.equal((await f.send({...op,after:"任意题面"})).status,400);
  assert.equal((await f.send({...op,revision:"旧账号"})).status,409);
  assert.equal((await f.send(op,{role:"transfer"})).status,403);
  for (const state of [{batchSource:{id:"batch"}}, {sourceConversationId:"parent"}, {imageIds:undefined}]) {
    f.store.updateBody(owner.uid, {...old,...state});
    assert.equal((await f.send(op)).status,409);
  }
  f.store.updateBody(owner.uid, old);
  setKind("chat"); assert.equal((await f.send(op)).status,409); setKind("question");
  f.store.sql.exec("CREATE TABLE learning_jobs(uid TEXT,rid TEXT,source_rid TEXT,state TEXT)");
  f.store.sql.exec("INSERT INTO learning_jobs VALUES(?,?,?,'running')", owner.uid, "child", recordId);
  assert.equal((await f.send(op)).status,409);
  f.store.sql.exec("DELETE FROM learning_jobs");
  const version = f.store.revision(owner.uid);
  assert.equal((await f.ok({...op,dryRun:true})).updated,0);
  assert.deepEqual(f.store.get(owner.uid,recordId),old);
  assert.equal(f.store.revision(owner.uid),version);
  const receipt = await f.ok(op);
  assert.deepEqual(receipt,{...owner,dryRun:false,checked:1,updated:1});
  const savedVersion = f.store.revision(owner.uid);
  assert.ok(savedVersion > version);
  assert.deepEqual(await f.ok(op),receipt);
  assert.equal(f.store.revision(owner.uid),savedVersion);
  assert.equal((await f.send({...op,id:randomUUID()})).status,409);
  assert.equal((await f.send({...op,recordId:randomUUID()})).status,409);
  assert.deepEqual(f.store.get(owner.uid, recordId),{...old, recognizedQuestion:after});
  assert.equal(f.store.kind(owner.uid,recordId),"question");
  const audit = f.store.one("SELECT value FROM huihui_store_meta WHERE name=?", "admin-operation:"+op.id).value;
  for (const secret of [before,after,op.beforeSha256,op.afterSha256,recordId]) assert.ok(!audit.includes(secret));
});

test("signed administrator recovery pins one held submission and replays the exact receipt", async t=>{
  const f=fixture(t);f.active();
  const uid=randomUUID(), owner={uid,username:"Synthetic"},batchId=randomUUID(),holdId=randomUUID();
  const {revision}=await f.ok({command:"add",...owner,id:uid,lookup:"synthetic",
    salt:randomBytes(16).toString("base64"),verifier:randomBytes(32).toString("base64")});
  const batch={id:batchId,title:"synthetic",kind:"homework",created:Date.now(),pages:[{pictureId:randomUUID()}],items:[],
    status:"failed",issue:"access_hold",_job:{action:"confirm",itemId:randomUUID(),requestId:randomUUID(),accessHoldId:holdId}};
  f.store.sql.exec("INSERT INTO study_batches(uid,id,body) VALUES(?,?,?)",uid,batchId,JSON.stringify(batch));
  const request={...owner,revision,command:"resume-batch-action",batchId,holdId:null};
  assert.equal((await f.ok(request)).holdId,holdId);
  const operation={...request,holdId,id:randomUUID()};
  assert.equal((await f.send(operation,{role:"transfer"})).status,403);
  assert.equal((await f.send({...operation,holdId:randomUUID()})).status,409);
  const receipt=await f.ok(operation);
  assert.equal(receipt.resumed,true);
  assert.deepEqual(await f.ok(operation),receipt);
  assert.equal((await f.send({...operation,batchId:randomUUID()})).status,409);
  const updated=JSON.parse(f.store.one("SELECT body FROM study_batches WHERE uid=? AND id=?",uid,batchId).body);
  assert.equal(updated.status,"queued");assert.equal(updated._job.requestId,batch._job.requestId);
});

async function pausedReview(t) {
  const f=fixture(t);f.active();
  const uid=randomUUID(),owner={uid,username:"Synthetic"},batchId=randomUUID(),pictureId=randomUUID();
  const {revision}=await f.ok({command:"add",...owner,id:uid,lookup:"synthetic",
    salt:randomBytes(16).toString("base64"),verifier:randomBytes(32).toString("base64")});
  const api=new Batches(f.store);
  f.store.putPicture(uid,pictureId,new Uint8Array([255,216,255,1]));
  api.create(uid,batchId,{kind:"homework",title:"private synthetic title",pages:[{pictureId}]});
  const old=api.get(uid,batchId),requestId=randomUUID();
  Object.assign(old,{status:"failed",issue:"temporary",error:"private failure"});
  Object.assign(old._job,{outputRevision:3,attempts:3,activityId:batchId,requestId,stoppedAt:Date.now()});
  old._receipts[requestId]={requestId,action:"retry"};
  api.save(uid,old,old._job,"invalid_output");
  const read={...owner,revision,command:"resume-batch-review",batchId,reviewToken:null};
  return {...f,api,old,read};
}

test("signed single-page review recovery uses normal retry once, keeps the task, and only returns a redacted receipt",async t=>{
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  const {store,api,old,read,send,ok}=await pausedReview(t);
  const {uid,batchId}=read,pictureId=old.pages[0].pictureId,picture=store.picture(uid,pictureId);
  const event=()=>store.one("SELECT ref,accepted,status,value FROM activity_events WHERE action='batch_homework'");
  const before=event(),checked=await ok(read);
  assert.deepEqual(Object.keys(checked).sort(),["resumed","reviewToken","stoppedAt"]);
  assert.equal(checked.resumed,false);
  assert.deepEqual(api.get(uid,batchId),old);
  const op={...read,reviewToken:checked.reviewToken,id:randomUUID()};
  assert.equal((await send(op,{role:"transfer"})).status,403);
  assert.equal((await send({...op,id:old._job.requestId})).status,409);
  assert.equal((await send({...op,revision:"0".repeat(64)})).status,409);
  assert.equal((await send({...op,reviewToken:""})).status,400);
  now+=5000;
  const receipt=await ok(op);
  assert.deepEqual(receipt,{resumed:true,stoppedAt:old._job.stoppedAt,queuedAt:now});
  const next=api.get(uid,batchId);
  assert.equal(next.status,"queued");
  assert.deepEqual(next._receipts,{...old._receipts,[op.id]:{requestId:op.id,action:"retry"}});
  assert.equal(next._job.startedAt,old._job.startedAt);
  assert.equal(next._job.queuedAt,now);
  assert.equal(next._job.activityId,old._job.activityId);
  assert.equal(next._job.attempts,0);
  assert.equal(next._job.outputRevision,0);
  assert.equal(next._job.stoppedAt,undefined);
  assert.deepEqual(next.pages,old.pages);
  assert.deepEqual(store.picture(uid,pictureId),picture);
  assert.deepEqual({...event()},{...before,status:"pending",value:"queued"});
  assert.equal(store.one("SELECT COUNT(*) AS n FROM activity_events").n,1);
  assert.equal(store.one("SELECT COUNT(*) AS n FROM study_batches").n,1);
  const audit=store.one("SELECT value FROM huihui_store_meta WHERE name=?","admin-operation:"+op.id).value;
  for (const secret of [old.title,old.error,pictureId,uid,batchId,op.reviewToken,read.username]) assert.ok(!audit.includes(secret));
  now+=601000;
  assert.deepEqual(await ok(op),receipt);
  assert.equal((await send({...op,batchId:randomUUID()})).status,409);
  assert.deepEqual(api.get(uid,batchId),next);
  // Even if a new review fails the same way, this batch cannot enter a second admin recovery loop.
  api.save(uid,old,old._job,"invalid_output");
  assert.equal((await send(read)).status,409);
  assert.equal((await send({...op,id:randomUUID()})).status,409);
  assert.deepEqual(api.get(uid,batchId),old);
});

test("review recovery fails closed on stale checks, mismatched activity, incomplete evidence and non-target jobs",async t=>{
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  const {store,api,old,read,send,ok}=await pausedReview(t);
  const {uid,batchId}=read;
  const reviewToken=(await ok(read)).reviewToken;
  for (const change of [
    {kind:"exam"},{status:"processing"},{issue:"service"},{pages:[...old.pages,...old.pages]},
    ...[{action:"confirm"},{groups:[]},{outputRevision:2},{stoppedAt:null},{token:randomUUID()},
      {activityId:randomUUID()},{startedAt:old._job.startedAt-1}]
      .map(fields=>({_job:{...old._job,...fields}}))
  ]) {
    store.sql.exec("UPDATE study_batches SET body=? WHERE uid=? AND id=?",JSON.stringify({...old,...change}),uid,batchId);
    assert.equal((await send(read)).status,409);
  }
  api.save(uid,{...old,issue:"verification"});
  assert.equal((await send({...read,reviewToken})).status,409);
  const fresh=await ok(read);
  now+=600000;
  assert.equal((await send({...read,reviewToken:fresh.reviewToken})).status,409);
  store.sql.exec("UPDATE activity_events SET reason='timeout'");
  assert.equal((await send(read)).status,409);
  store.sql.exec("UPDATE activity_events SET reason='invalid_output'");
  const op={...read,reviewToken:(await ok(read)).reviewToken,id:randomUUID()};
  for (let i=0;i<12;i++) api.create(uid,randomUUID(),old._initial);
  assert.equal((await send(op)).status,429);
  assert.equal(store.one("SELECT 1 FROM huihui_store_meta WHERE name=?","admin-operation:"+op.id),null);
  store.sql.exec("DELETE FROM study_batch_pictures WHERE uid=? AND bid=?",uid,batchId);
  assert.equal((await send(read)).status,409);
  assert.equal(api.get(uid,batchId).status,"failed");
});
