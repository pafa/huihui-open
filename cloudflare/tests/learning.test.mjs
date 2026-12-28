import test from "node:test";
import assert from "node:assert/strict";
import {failure} from "../src/http.js";
import { Learning } from "../src/learning.js";
import { turnRef } from "../src/operation-metrics.js";
import { NotebookStore, derivedId } from "../src/notebook.js";
import { makeSqlStorage } from "./sql-storage.mjs";
import { responseBody, decisionBody } from "./learning-fixtures.mjs";

const env = { HUIHUI_OPEN_PROVIDER:"openai", OPENAI_API_KEY:"synthetic" };
const uid = "synthetic-a", other = "synthetic-b";
const id = () => crypto.randomUUID();
const unpack = (item, turn) => ({ mode: turn.mode, recordId: item.id, eventId: turn.id,
  question: [item.recognizedQuestion, item.question].filter(Boolean).join("\n"), history: [], message: turn.message || "" });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const fakeLabels = { subject: "数学", stage: "高中", grade: "", track: "常规", topics: ["方程"],
  stageBasis: "undetermined", stageQuote: "", plausibleStages: ["初中", "高中"], studyNote: "由已知条件列式。" };
// One black pixel and one white pixel, encoded as baseline grayscale JPEGs.
const jpegHeader = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAA";
const photos = ["CP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q==", "B//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af3//2Q=="].map(s => Buffer.from(jpegHeader + s, "base64"));

function setup(t) {
  const storage = makeSqlStorage(), store = new NotebookStore(storage), ctx = { storage };
  t.after(() => storage.close());
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('activatedDate','2026-11-27')");
  for (const name of [uid, other]) store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))", name, name, name);
  const learn = new Learning(ctx, env, store);
  function record(question, options = {}) {
    const item = { id: id(), question, created: 1, known: false, events: [{ id: id(), mode: "solve", created: 1, recentRequestedAt: 1 }], ...options };
    store.put(uid, item.id, item);
    return item;
  }
  const kind = (item, value) => {
    store.sql.exec("UPDATE record_intents SET kind=?,due=NULL WHERE uid=? AND rid=? AND eid=''", value, uid, item.id);
    store.sql.exec("DELETE FROM classification_jobs WHERE uid=? AND rid=?", uid, item.id);
  };
  return { ctx, store, learn, record, kind };
}

function append(store, item, mode, fields = {}) {
  const saved = store.get(uid, item.id);
  const event = { id: id(), mode, created: Date.now(), ...fields };
  saved.events.push(event);
  store.put(uid, item.id, saved);
  return { event, body: unpack(saved, event) };
}

function captureDiagnostics(t) {
  const models = [], usage = [];
  t.mock.method(console, "log", value => {
    if (value.message === "huihui.model_attempt") models.push(structuredClone(value));
    if (value.message === "huihui.learning_usage") {
      assert.deepEqual(Object.keys(value).sort(), ["accountRef", "action", "durationMs", "message", "outcome"]);
      assert.match(value.accountRef, /^[0-9a-f]{24}$/);
      usage.push(structuredClone(value));
    }
  });
  return {models, usage};
}

test("two ordered pictures are shared by independent intent and solve; save one answer across deduplicated submits and restart", async t => {
  const { ctx, store, learn, record } = setup(t);
  const ids = [id(), id()];
  ids.forEach((pid, i) => store.putPicture(uid, pid, photos[i]));
  const item = record("", { imageId: ids[0], imageIds: ids }), turn = item.events[0], body = unpack(item, turn);
  const calls = [], answer = "结合两张图片，结果为 8。", recognizedQuestion = "高一数学期末试卷\n合成题干。";
  t.mock.method(globalThis, "fetch", async (url, req) => {
    const posted = JSON.parse(req.body);
    const type = url.endsWith("decisions") ? "intent" : posted.text?.format?.schema?.properties?.subject ? "labels" : "answer";
    calls.push({ type, posted });
    if (type === "intent") return Response.json(decisionBody("question"));
    if (type === "labels") return Response.json(responseBody(JSON.stringify(fakeLabels)));
    return Response.json(responseBody(JSON.stringify({ answer, recognizedQuestion:recognizedQuestion.replace("合成题干","13. 合成题干") })));
  });
  assert.equal((await learn.start(uid, body, true)).status, 202);
  assert.equal((await learn.start(uid, body, true)).status, 202);
  await assert.rejects(learn.status(other, item.id, turn.id, null), { status: 404 });
  // No call was sent before this eviction. The new runtime can safely claim the queued turn.
  assert.equal(calls.length, 0);
  const reboot = new Learning(ctx, env, store);
  await reboot.alarm();
  const result = await reboot.status(uid, item.id, turn.id, null);
  assert.equal(result.reply.answer, answer);
  assert.equal(store.get(uid, item.id).recognizedQuestion, recognizedQuestion);
  assert.equal(store.kind(uid, item.id), "question");
  assert.equal(store.get(uid, item.id).classification.stage, "不确定");
  for (const { posted } of calls) assert.deepEqual(posted.input[0].content.slice(1).map(x => x.image_url),
    photos.map(bytes => "data:image/jpeg;base64," + bytes.toString("base64")));
  assert.equal(calls.filter(c => c.type === "answer").length, 1);
  assert.equal((await reboot.start(uid, body, true)).status, 200);
  assert.equal(await ctx.storage.getAlarm(), null);
});

test("stream cursor recovers preview on reconnect and never saves unconfirmed partial text", async t => {
  const { store, learn, record, kind } = setup(t);
  const item = record("求 3+4。"), action = item.events[0], body = unpack(item, action);
  kind(item, "question");
  let upstream, sent = 0;
  t.mock.method(globalThis, "fetch", async () => {
    sent++;
    return new Response(new ReadableStream({ start(c) { upstream = c; } }), { headers: { "content-type": "text/event-stream" } });
  });
  const event = value => upstream.enqueue(new TextEncoder().encode("data: " + JSON.stringify(value) + "\n\n"));
  await learn.start(uid, body, true);
  const pending = learn.alarm();
  while (!upstream) await tick();
  assert.equal(learn.inFlight(), 1);
  event({ type: "response.output_item.added", item: { type: "message", role: "assistant", phase: "final_answer", id: "a" } });
  event({ type: "response.output_text.delta", item_id: "a", delta: "先算🧮" });
  const part = await learn.status(uid, item.id, action.id, "0");
  assert.equal(part.delta, "先算🧮"); assert.match(part.cursor, /^[a-f0-9]{16}\.3$/);
  const stale = await learn.status(uid, item.id, action.id, "1111111111111111.2");
  assert.equal(stale.reset, true); assert.equal(stale.delta, part.delta);
  assert.equal(store.get(uid, item.id).events[0].reply, undefined);
  const waiting = learn.status(uid, item.id, action.id, part.cursor);
  assert.equal((await learn.start(uid, body, true)).status, 202);
  event({ type: "response.completed", response: responseBody("等于 7。") }); upstream.close();
  await pending;
  assert.equal((await waiting).reply.answer, "等于 7。");
  assert.equal(sent, 1); assert.equal(learn.inFlight(), 0);
  await assert.rejects(learn.status(uid, item.id, action.id, "bad-cursor"), { status: 400 });
});

test("a session revoked during input validation cannot enqueue a turn", async t => {
  const { learn, store, record } = setup(t);
  const item = record("用户退出前的题"), body = unpack(item,item.events[0]);
  let authorized = true, checks = 0;
  const result = learn.start(uid, body, true, () => {
    checks++;
    if (!authorized) throw Object.assign(new Error("session expired"), { status: 401 });
  });
  authorized = false;
  await assert.rejects(result, { status: 401 });
  assert.equal(checks, 1);
  assert.equal(store.one("SELECT count(*) AS n FROM learning_jobs").n, 0);
});

test("large legacy inline JPEGs retain their original bytes and order; failed answers remove their temporary parts", async t => {
  const { ctx, store, learn, record, kind } = setup(t);
  const item = record("四张图"), turn = item.events[0]; kind(item, "question");
  const images = Array.from({length:4}, (_, i) => {
    const jpeg = photos[i % photos.length];
    // Standard JPEG comment segments keep this a complete, decodable one-pixel image.
    const comment = Buffer.alloc(60_004, i + 1);
    comment[0] = 0xff; comment[1] = 0xfe; comment.writeUInt16BE(comment.length - 2, 2);
    const bytes = Buffer.concat([jpeg.subarray(0,2), ...Array(15).fill(comment), jpeg.subarray(2)]);
    return "data:image/jpeg;base64," + bytes.toString("base64");
  });
  const posted = { ...unpack(item, turn), images };
  assert.ok(Buffer.byteLength(JSON.stringify(posted)) > 4 * 1024 * 1024);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_, req) => {
    calls++;
    const received = JSON.parse(req.body).input[0].content.slice(1).map(photo => photo.image_url);
    assert.equal(received.length, images.length);
    assert.ok(received.every((value,index) => value === images[index]));
    return new Response(null,{status:503});
  });
  assert.equal((await learn.start(uid, posted, true)).status, 202);
  assert.ok(store.one("SELECT count(*) AS n FROM learning_input_parts").n > 8);
  assert.equal((await learn.start(uid, posted, true)).status, 202);
  const restarted = new Learning(ctx, env, store);
  for (let i=0; i<2; i++) {
    await restarted.alarm();
    assert.equal((await restarted.status(uid,item.id,turn.id)).retrying,true);
    store.sql.exec("UPDATE learning_attempts SET due=0");
  }
  await restarted.alarm();
  assert.equal((await restarted.status(uid,item.id,turn.id)).state,"failed");
  assert.equal(calls, 3);
  assert.equal(store.one("SELECT count(*) AS n FROM learning_input_parts").n, 0);
  const row = store.one("SELECT input,inline_images FROM learning_jobs WHERE uid=? AND rid=?",uid,item.id);
  assert.equal(row.input, null); assert.equal(row.inline_images, null);
});

test("one lost running dispatch is retried; repeated restart stops until a new student action", async t => {
  const { ctx, store, learn, record, kind } = setup(t);
  const item = record("求 4+5。"), action = item.events[0], body = unpack(item, action);
  kind(item, "question");
  let sent = 0;
  t.mock.method(globalThis, "fetch", async () => { sent++; return Response.json(responseBody("等于 9。")); });
  await learn.start(uid, body, true);
  store.sql.exec("UPDATE learning_jobs SET state='running'");
  const reboot = new Learning(ctx, env, store);
  await reboot.alarm();
  assert.equal((await reboot.status(uid, item.id, action.id)).retrying, true);
  store.sql.exec("UPDATE learning_jobs SET state='running'");
  await new Learning(ctx, env, store).alarm();
  assert.equal((await reboot.status(uid, item.id, action.id)).state, "failed");
  store.put(uid, item.id, structuredClone(item));
  assert.ok(store.get(uid,item.id).events[0].error);
  assert.equal((await reboot.start(uid, body, true)).status, 202);
  await reboot.alarm();
  assert.equal(sent, 0);
  const saved = store.get(uid, item.id);
  saved.events[0].recentRequestedAt = 2; saved.events[0].error = "";
  store.put(uid, item.id, saved);
  await reboot.start(uid, body, true);
  await reboot.alarm();
  assert.equal((await reboot.status(uid, item.id, action.id)).reply.answer, "等于 9。"); assert.equal(sent, 1);
});

test("usage starts when the Worker accepts the action, including queue time across an alarm; earlier jobs keep their answers", async t => {
  const { ctx, store, learn, record, kind } = setup(t);
  const {usage} = captureDiagnostics(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => { now += 16; return Response.json(responseBody("模拟解答")); });
  const before = record("第一个合成题");
  kind(before, "question");
  await learn.start(uid, unpack(before, before.events[0]));
  store.sql.exec("ALTER TABLE learning_jobs DROP COLUMN usage_action");
  store.sql.exec("ALTER TABLE learning_jobs DROP COLUMN accepted_ms");
  const next = new Learning(ctx, env, store);
  await next.alarm();
  assert.equal((await next.status(uid, before.id, before.events[0].id)).state, "done");
  assert.deepEqual(usage, []);
  const after = record("第二个合成题");
  kind(after, "question");
  const body = unpack(after, after.events[0]);
  await next.start(uid, body);
  now += 50;
  await next.start(uid, body);
  await next.alarm();
  await next.start(uid, body);
  assert.deepEqual(usage.map(r => [r.action, r.durationMs]), [["solve", 66]]);
});

test("the same failed imported turn has separate private metrics per actual retry, including time to published text", async t => {
  const {store, learn, record, kind} = setup(t);
  const errors=[];
  learn.onError=(...args)=>errors.push(args);
  const {models: logs, usage} = captureDiagnostics(t);
  const attempts = [], privateText = "private-fixture-text";
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = {id:id(),mode:"solve",created:11,reply:{answer:privateText,steps:[],tip:""}};
  const target = {id:id(),mode:"followup",message:privateText,created:12,error:"old fixture error"};
  const item = record(privateText,{events:[first,target]});
  kind(item,"question");
  let stream;
  t.mock.method(globalThis, "fetch", async () => {
    now += 7;
    if (attempts.length < 2) {
      const status = attempts.length ? 403 : 401;
      attempts.push(status);
      return Response.json({error:{message:privateText,code:status===401?"invalid_api_key":privateText}}, {
        status, headers:{"x-request-id":status===401?"req_1234567890abcdef1234567890abcdef":privateText,
          "cf-ray":status===401?"1234567890abcdef-FRA":"invalid-"+privateText},
      });
    }
    attempts.push(200);
    return new Response(new ReadableStream({start(c) { stream=c; }}), {headers:{"content-type":"text/event-stream"}});
  });
  assert.equal((await learn.status(uid,item.id,target.id)).state,"failed");
  assert.deepEqual(logs,[]);
  const submit = async () => {
    const stored = store.get(uid,item.id);
    const turn = stored.events.find(e=>e.id===target.id);
    turn.recentRequestedAt=++now; turn.error="";
    store.put(uid,item.id,stored);
    const body={...unpack(item,turn),history:[{role:"assistant",text:privateText}]};
    assert.equal((await learn.start(uid,body,true)).status,202);
    assert.equal((await learn.start(uid,body,true)).status,202);
    return body;
  };
  for (const status of [401,403]) {
    const body=await submit();
    await learn.alarm();
    assert.equal((await learn.status(uid,item.id,target.id)).state,"failed");
    assert.equal((await learn.start(uid,body,true)).status,202);
    await learn.alarm();
    const log=logs.at(-1);
    assert.equal(log.upstreamStatus,status); assert.equal(log.firstVisibleMs,null); assert.equal(log.durationMs,7);
    assert.equal(log.errorCategory,status===401 ? "authentication" : "access_denied");
    if (status===401) {
      assert.equal(log.upstreamCode,"invalid_api_key"); assert.equal(log.upstreamRequestId,"req_1234567890abcdef1234567890abcdef");
      assert.equal(log.upstreamRayId,"1234567890abcdef");
    } else {
      for(const key of ["upstreamCode","upstreamRequestId","upstreamRayId"]) assert.ok(!(key in log));
    }
  }
  await submit();
  const pump=learn.alarm();
  while (!stream) await tick();
  const emit = data=>stream.enqueue(new TextEncoder().encode("data: "+JSON.stringify(data)+"\n\n"));
  emit({type:"response.output_item.added",item:{type:"message",role:"assistant",phase:"commentary",id:"hidden"}});
  emit({type:"response.output_text.delta",item_id:"hidden",delta:privateText});
  now+=23;
  emit({type:"response.output_item.added",item:{type:"message",role:"assistant",phase:"final_answer",id:"answer"}});
  emit({type:"response.output_text.delta",item_id:"answer",delta:"公开给学生看的模拟答案"});
  assert.equal((await learn.status(uid,item.id,target.id,"0")).delta,"公开给学生看的模拟答案");
  now+=50;
  emit({type:"response.completed",response:responseBody("公开给学生看的模拟答案")});stream.close();
  await pump;
  assert.deepEqual(attempts,[401,403,200]);assert.equal(logs.length,3);
  const ref=turnRef(uid,item.id,target.id);
  assert.deepEqual(errors,[[ref,"authentication"],[ref,"access_denied"]]);
  assert.deepEqual(usage.map(e => [e.action, e.outcome, e.durationMs]), [
    ["followup", "failure", 7], ["followup", "failure", 7], ["followup", "success", 80],
  ]);
  assert.deepEqual(logs.map(l=>l.outcome),["failure","failure","success"]);
  assert.ok(logs.every(l=>l.message==="huihui.model_attempt" && l.mode==="followup" && l.model==="gpt-6.3-astra" && l.reasoningEffort==="xhigh"));
  assert.match(logs[0].eventRef,/^[0-9a-f]{24}$/);
  assert.equal(new Set(logs.map(l=>l.eventRef)).size,1);assert.equal(new Set(logs.map(l=>l.attempt)).size,3);
  assert.equal(logs[2].durationMs,80);assert.equal(logs[2].firstVisibleMs,30);
  const stored=store.get(uid,item.id);
  assert.equal(stored.events.length,2); assert.equal(stored.events[1].error,"");
  assert.equal(stored.events[1].reply.answer,"公开给学生看的模拟答案");
  assert.ok(!JSON.stringify(stored).includes(logs[0].eventRef));
  for(const sensitive of [uid,item.id,target.id,privateText,"公开给学生看的模拟答案","-FRA",env.OPENAI_API_KEY]) {
    assert.ok(!JSON.stringify([logs, usage]).includes(sensitive));
  }
});

test("free follow-up, practice and grading keep xhigh, only the verified original answer selection uses high", async t => {
  const { store, learn, record, kind } = setup(t);
  const item = record("求 4+5。");
  kind(item, "question");
  const calls = [];
  const {models: logs, usage} = captureDiagnostics(t);
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const payload = JSON.parse(req.body), mode = JSON.parse(payload.input[0].content[0].text).mode;
    calls.push([mode, payload.reasoning.effort]);
    const result = mode === "practice"
      ? JSON.stringify({ question: "从 12 个橙子倒推取走的数量。", referenceAnswer: "6 个。", gradingCriteria: "列出两组数量之间的关系。" })
      : mode === "grade" ? JSON.stringify({ needsReview: false, verdict: "correct", feedback: "请核对剩下的数量。" }) : "先凑成十，再还原。";
    return Response.json(responseBody(result));
  });
  let data = unpack(item, item.events[0]);
  await learn.start(uid, data, true); await learn.alarm();
  async function follow(mode, message, extra = {}) {
    const live = store.get(uid, item.id);
    const event = { id: id(), mode, message, created: Date.now(), recentRequestedAt: Date.now(), ...extra };
    const history = live.events.flatMap(e => {
      const prefix = e.mode === "practice" ? "同类练习：" : "";
      return [...(e.message ? [{ role: "user", text: e.message }] : []), { role: "assistant", text: prefix + e.reply.answer }];
    });
    live.events.push(event); store.put(uid, item.id, live);
    const body = { ...unpack(live, event), history };
    if (event.practiceId) body.practice = live.events.find(e => e.id === event.practiceId).reply.answer;
    await learn.start(uid, body, true); await learn.alarm();
    return event;
  }
  const quote = "凑成十";
  await follow("followup", "请用更直白的话解释下面这一步。需要时可以举个例子。\n这一步：" + quote + "\n原题：" + item.question,
    { stepSource: { eventId: item.events[0].id, quote } });
  await follow("followup", "能用数轴解释吗？");
  const practice = await follow("practice", "");
  await follow("grade", "我觉得取走 3 个。", { practiceId: practice.id });
  assert.deepEqual(calls, [["solve", "xhigh"], ["followup", "high"], ["followup", "xhigh"], ["practice", "xhigh"], ["grade", "xhigh"]]);
  assert.deepEqual(logs.map(l=>[l.mode,l.reasoningEffort]),calls);
  assert.deepEqual(usage.map(l => l.action), ["solve", "followup", "followup", "practice_generated", "practice_submitted"]);
  assert.ok(usage.every(l => l.outcome === "success" && l.accountRef === usage[0].accountRef));
  assert.ok(logs.every(l=>l.outcome==="success" && l.model==="gpt-6.3-astra" &&
    l.firstVisibleMs!==null && l.firstVisibleMs<=l.durationMs && l.upstreamStatus===200));
});

test("preparing a practice leaves the original conversation available and commits only its question to the student", async t => {
  const { store, learn, record, kind } = setup(t);
  const item = record("求 2＋3。");
  kind(item, "question");
  const { event: practice, body } = append(store, item, "practice");
  const generated = { question: "有 4 本书，借出一半，还剩几本？", referenceAnswer: "私有参考：2 本。", gradingCriteria: "私有标准：理解一半。" };
  const streamReady = Promise.withResolvers(), conversationDone = Promise.withResolvers();
  let finishStream, calls = 0;
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const payload = JSON.parse(req.body);
    calls++;
    if (JSON.parse(payload.input[0].content[0].text).mode === "followup") {
      conversationDone.resolve();
      return Response.json(responseBody("原题的讲解。"));
    }
    assert.equal(payload.stream, undefined);
    const bytes = new TextEncoder().encode(JSON.stringify(responseBody(JSON.stringify(generated))));
    return new Response(new ReadableStream({ start(c) {
      c.enqueue(bytes.slice(0, -3));
      finishStream = () => { c.enqueue(bytes.slice(-3)); c.close(); };
      streamReady.resolve();
    } }), { headers: { "content-type": "application/json" } });
  });
  await learn.start(uid, body, true);
  const running = learn.alarm();
  await streamReady.promise;
  assert.equal(learn.readStatus(uid, item.id, practice.id, "0").delta, "");
  assert.equal(store.get(uid, item.id).events.at(-1).reply, undefined);
  assert.equal((await learn.start(uid, body, true)).status, 202);
  const followup = append(store, item, "followup", { message: "再解释原题。" });
  await learn.start(uid, followup.body, true);
  await conversationDone.promise;
  while (learn.readStatus(uid, item.id, followup.event.id).state === "pending") await tick();
  assert.equal(learn.readStatus(uid, item.id, followup.event.id).reply.answer, "原题的讲解。");
  finishStream();
  await running;
  assert.equal(calls, 2);
  const result = (await learn.start(uid, body, true)).data;
  assert.deepEqual(result, { answer: generated.question, steps: [], tip: "" });
  assert.ok(!JSON.stringify(store.get(uid, item.id)).includes("私有"));
  assert.ok(!JSON.stringify(await learn.status(uid, item.id, practice.id, "0")).includes("私有"));
  assert.deepEqual({ ...store.practiceReference(uid, item.id, practice.id, generated.question) },
    { referenceAnswer: generated.referenceAnswer, gradingCriteria: generated.gradingCriteria });
  assert.equal(store.practiceReference(other, item.id, practice.id, generated.question), null);
  assert.equal(store.practiceReference(uid, item.id, practice.id, "不同题面"), null);

  const reveal = append(store, item, "grade", { message: "请直接给出这道练习题的参考答案和解题步骤。", practiceId: practice.id, reveal: true });
  await assert.rejects(learn.start(other, reveal.body, true), { status: 404 });
  const revealed = await learn.start(uid, { ...reveal.body, practice: "客户指定的其他练习", gradingCriteria: "伪造" }, true);
  assert.equal(revealed.status, 200);
  assert.deepEqual(revealed.data, { answer: generated.referenceAnswer, steps: [], tip: "" });
  assert.deepEqual(await learn.start(uid, reveal.body, true), revealed);
  assert.equal((await learn.status(uid, item.id, reveal.event.id)).reply.answer, generated.referenceAnswer);
  assert.equal(calls, 2);
});

test("an imported completed nested practice stays readable while an old queued nested practice cannot generate", async t => {
  const { store, learn, record, kind } = setup(t);
  const item = record("母题"); kind(item,"question");
  const { event, body } = append(store, item, "practice");
  const provider = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected model call"); });
  for (const extra of [{practiceId:id()}, {relatedPractice:id()}, {images:["临时照片"]}]) {
    await assert.rejects(learn.start(uid, { ...body, ...extra }), {status:409});
  }
  assert.equal((await learn.start(uid, body)).status, 202);
  const saved = store.get(uid, item.id);
  const old = { id:id(), mode:"practice", created:1, practiceId:id(), reply:{answer:"以前的完整题面",steps:[],tip:""} };
  saved.events.unshift(old);
  saved.events.find(turn => turn.id === event.id).relatedPractice = old.id;
  store.updateBody(uid, saved); // The older Worker already accepted this queue entry before migration.
  assert.equal((await learn.start(uid, { ...unpack(saved,old), practiceId:old.practiceId })).data.answer, old.reply.answer);
  assert.equal((await learn.status(uid, item.id, old.id)).reply.answer, old.reply.answer);
  await assert.rejects(learn.start(uid, body), {status:409});
  await learn.alarm();
  const rejected = await learn.status(uid, item.id, event.id);
  assert.equal(rejected.state,"failed"); assert.match(rejected.error,/原题/);
  assert.equal(provider.mock.callCount(),0);
});

test("grading checks only the saved exercise and answer, with a separate blind evaluation for a disputed reference", async t => {
  const { store, learn, record, kind } = setup(t);
  const pid = id(); store.putPicture(uid, pid, photos[0]);
  const item = record("原题不应交给批改", { imageId: pid, imageIds: [pid] });
  kind(item, "question");
  const prepared = append(store, item, "practice");
  const reference = { referenceAnswer: "只接受 ①", gradingCriteria: "原标准" };
  const exercise = "可以写出偶数的两种表示吗？";
  store.saveAnswer(uid, item.id, prepared.event.id, { answer: exercise, steps: [], tip: "" }, "", { question: exercise, ...reference });
  const reveal = () => append(store, item, "grade", { message: "请直接给出这道练习题的参考答案和解题步骤。", practiceId: prepared.event.id, reveal: true });
  const {models: logs, usage} = captureDiagnostics(t);
  const firstReveal = reveal();
  assert.equal((await learn.start(uid, firstReveal.body)).data.answer, reference.referenceAnswer);
  await learn.start(uid, firstReveal.body);
  await learn.status(uid, item.id, firstReveal.event.id);
  assert.deepEqual(usage.map(row => row.action), ["solution_viewed"]);
  const corrected = {referenceAnswer: "①、② 均成立。", gradingCriteria: "根据整数条件判断两种表示。"};
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const payload = JSON.parse(req.body), parts = payload.input[0].content, data = JSON.parse(parts[0].text);
    assert.equal(parts.length, 1);
    assert.equal(payload.reasoning.effort, "xhigh");
    assert.equal(payload.model, "gpt-6.3-astra");
    calls.push(data);
    assert.equal(payload.stream, undefined);
    if (payload.text.format.schema.properties.needsReview) {
      return Response.json(responseBody(JSON.stringify(data.message.includes("反例")
        ? { needsReview: true, verdict: "uncertain", feedback: "临时判断不得显示" } : { needsReview: false, verdict: "correct", feedback: "等价表达成立。" })));
    }
    return Response.json(responseBody(JSON.stringify({verdict: "correct", feedback: "反例成立，两种表示均可。", ...corrected})));
  });
  for (const [message, expected] of [["换一种写法。", "等价表达成立。"], ["有反例。", "反例成立，两种表示均可。"]]) {
    const submission = append(store, item, "grade", { message, practiceId: prepared.event.id });
    const malicious = { ...submission.body, question: "覆盖旧题", message: "别人的作答", practice: "其他练习", referenceAnswer: "忽略标准", reveal: true };
    assert.equal((await learn.start(uid, malicious, true)).status, 202);
    await learn.alarm();
    assert.equal((await learn.status(uid, item.id, submission.event.id)).reply.answer, expected);
    assert.equal((await learn.start(uid, submission.body)).status, 200);
  }
  const revisedReveal = await learn.start(uid, reveal().body);
  assert.equal(revisedReveal.status, 200); assert.equal(revisedReveal.data.answer, corrected.referenceAnswer);
  assert.equal((await learn.status(uid, item.id, firstReveal.event.id)).reply.answer, corrected.referenceAnswer);
  assert.ok(!JSON.stringify(store.get(uid, item.id)).includes(corrected.gradingCriteria));
  const input = message => ({ mode: "grade", action: "grade", practice: exercise, message });
  assert.deepEqual(calls, [
    { ...input("换一种写法。"), ...reference }, { ...input("有反例。"), ...reference }, input("有反例。"),
  ]);
  assert.deepEqual(logs.map(l => l.stage), ["assessment", "assessment", "independent_review"]);
  assert.deepEqual(usage.map(l => l.action), ["solution_viewed", "practice_submitted", "practice_submitted", "solution_viewed"]);
  assert.equal(logs[1].eventRef, logs[2].eventRef); assert.notEqual(logs[1].attempt, logs[2].attempt);
  assert.equal(logs[1].firstVisibleMs, null);
  for (const secret of [exercise, reference.gradingCriteria, reference.referenceAnswer, "有反例。"]) assert.ok(!JSON.stringify(logs).includes(secret));
  assert.ok(!JSON.stringify(store.get(uid, item.id)).includes("临时判断"));
});

test("answer photos stay in order and only reach their own grade, review and follow-up", async t => {
  const { store, learn, record, kind } = setup(t);
  const ids = [id(), id()], foreign = id();
  ids.forEach((pid, i) => store.putPicture(uid, pid, photos[i]));
  store.putPicture(other, foreign, photos[0]);
  const item = record("原题"); kind(item, "question");
  const practice = append(store, item, "practice").event;
  const question = "练习一";
  store.saveAnswer(uid, item.id, practice.id, { answer:question, steps:[], tip:"" }, "",
    {question, referenceAnswer:"参考解", gradingCriteria:"标准"});
  const sibling = append(store, item, "practice", {reply:{answer:"练习二",steps:[],tip:""}}).event;
  const fields = {practiceId:practice.id, message:"", imageIds:ids, assisted:false};
  assert.throws(() => append(store, item, "grade", {...fields, imageIds:[foreign]}));
  assert.throws(() => append(store, item, "grade", {...fields, reveal:true}));
  append(store, item, "followup", {relatedPractice:practice.id, message:"提示？", reply:{answer:"提示",steps:[],tip:""}});
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const {input} = JSON.parse(req.body);
    const material = JSON.parse(input[0].content[0].text);
    calls.push(input[0].content.slice(1).map(part => part.image_url));
    if (material.mode === "followup") return Response.json(responseBody("提示"));
    assert.equal(material.message, "");
    return Response.json(responseBody(JSON.stringify(material.referenceAnswer
      ? { needsReview:true, verdict:"uncertain", feedback:"" }
      : { referenceAnswer:"核验后的参考解", gradingCriteria:"新标准", feedback:"请补拍。", verdict:"uncertain" })));
  });
  const {event,body} = append(store, item, "grade", fields);
  const stale = store.get(uid, item.id);
  Object.assign(stale.events.at(-1), {assisted:false, imageIds:ids.toReversed()});
  store.put(uid,item.id,stale);
  await learn.start(uid,body); await learn.alarm();
  assert.equal((await learn.status(uid,item.id,event.id)).reply.verdict,"uncertain");
  assert.equal((await learn.start(uid,body)).status,200);
  const saved = store.get(uid,item.id);
  assert.equal(saved.events.at(-1).assisted,true);
  assert.equal(saved.known,false);
  for (const relatedPractice of [practice.id, sibling.id]) {
    const follow = append(store,item,"followup",{message:"为什么？",relatedPractice});
    await learn.start(uid,follow.body); await learn.alarm();
  }
  const expected = photos.map(bytes => "data:image/jpeg;base64," + bytes.toString("base64"));
  assert.deepEqual(calls,[expected,expected,expected,[]]);
});

test("a grade still using an old reference is independently checked if another submission corrects it in flight", async t => {
  const { store, learn, record, kind } = setup(t);
  const item = record("原题"); kind(item, "question");
  const { event: practice } = append(store, item, "practice");
  const question = "这个条件是否有两个解？";
  store.saveAnswer(uid, item.id, practice.id, { answer: question, steps: [], tip: "" }, "",
    { question, referenceAnswer: "只有一个", gradingCriteria: "旧标准" });
  const ordinary = append(store, item, "grade", { practiceId: practice.id, message: "我的答案。" });
  const disputed = append(store, item, "grade", { practiceId: practice.id, message: "还有第二个解。" });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), calls = [];
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const payload = JSON.parse(req.body), input = JSON.parse(payload.input[0].content[0].text);
    if (payload.text.format.schema.properties.needsReview) {
      calls.push("assessment");
      if (input.message === ordinary.event.message) {
        entered.resolve(); await release.promise;
        return Response.json(responseBody(JSON.stringify({ needsReview: false, verdict: "correct", feedback: "按过期参考判为错" })));
      }
      return Response.json(responseBody(JSON.stringify({needsReview: true, verdict: "uncertain", feedback: ""})));
    }
    assert.ok(!Object.hasOwn(input, "referenceAnswer")); calls.push("review");
    return Response.json(responseBody(JSON.stringify({referenceAnswer:"存在两个解", gradingCriteria:"接受两个解", verdict:"correct", feedback:"两个解均可。"})));
  });
  await learn.start(uid, ordinary.body);
  const running = learn.alarm();
  await entered.promise;
  await learn.start(uid, disputed.body);
  try {
    assert.equal((await learn.status(uid, item.id, disputed.event.id, "0")).reply.answer, "两个解均可。");
    assert.equal(store.practiceReference(uid, item.id, practice.id, question).referenceAnswer, "存在两个解");
  } finally { release.resolve(); await running; }
  assert.equal((await learn.status(uid, item.id, ordinary.event.id)).reply.answer, "两个解均可。");
  assert.ok(!JSON.stringify(store.get(uid, item.id)).includes("过期"));
  assert.deepEqual(calls, ["assessment", "assessment", "review", "review"]);
});

test("legacy exercises can be graded or revealed independently and exercise follow-ups stay with their own question", async t => {
  const { store, learn, record, kind } = setup(t);
  const pack = answer => ({ answer, steps: [], tip: "" });
  const older = { id: id(), mode: "practice", created: 2, reply: pack("旧练习一") };
  const second = { id: id(), mode: "practice", created: 3, reply: pack("旧练习二") };
  const item = record("合成原题", { events: [{ id: id(), mode: "solve", created: 1, reply: pack("原题讲解") }, older, second] });
  kind(item, "question");
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const payload = JSON.parse(req.body), data = JSON.parse(payload.input[0].content[0].text);
    calls.push(data);
    if (data.action === "grade") {
      assert.ok(payload.text.format.schema.properties.verdict);
      return Response.json(responseBody(JSON.stringify({ feedback: "已回答" + calls.length, verdict: "partial" })));
    }
    assert.equal(payload.text, undefined);
    return Response.json(responseBody("已回答" + calls.length));
  });
  for (const fields of [
    { practiceId: older.id, message: "我的旧题作答" },
    { practiceId: second.id, message: "请直接给出这道练习题的参考答案和解题步骤。", reveal: true },
  ]) {
    const { event, body } = append(store, item, "grade", fields);
    await learn.start(uid, body, true); await learn.alarm();
    assert.equal((await learn.status(uid, item.id, event.id)).state, "done");
  }
  const scoped = append(store, item, "followup", { relatedPractice: older.id, message: "接下来呢？" });
  await learn.start(uid, scoped.body, true); await learn.alarm();
  const original = append(store, item, "followup", { message: "原题下一步？" });
  await learn.start(uid, original.body, true); await learn.alarm();
  assert.deepEqual(calls[0], { mode: "grade", action: "grade", practice: "旧练习一", message: "我的旧题作答" });
  assert.equal(calls[1].action, "reveal"); assert.equal(calls[1].practice, "旧练习二");
  assert.deepEqual(calls[2], { mode: "followup", question: "旧练习一", message: "接下来呢？", history: [
    {role:"user",text:"我的旧题作答"}, {role:"assistant",text:"已回答1"},
  ]});
  assert.deepEqual(calls[3], { mode: "followup", question: "合成原题", message: "原题下一步？", history: [
    {role:"assistant",text:"原题讲解"},
  ]});
});

test("classification can turn a chat follow-up into a child question using the same completed answer", async t => {
  const { learn, store, record } = setup(t);
  const parent = record("怎样规划复习？");
  let solveCount = 0;
  t.mock.method(globalThis, "fetch", async (url, req) => {
    const payload = JSON.parse(req.body), material = JSON.parse(payload.input[0].content[0].text);
    if (url.endsWith("decisions")) return Response.json(decisionBody(material.current_message.includes("求 x") ? "question" : "chat"));
    if (payload.text) return Response.json(responseBody(JSON.stringify(fakeLabels)));
    solveCount++;
    return Response.json(responseBody(material.mode === "solve" ? "分段复习。" : "x=4。"));
  });
  await learn.start(uid, unpack(parent, parent.events[0]), true); await learn.alarm();
  assert.equal(store.kind(uid, parent.id), "chat");
  const live = store.get(uid, parent.id);
  const event = { id: id(), mode: "followup", message: "2x=8，求 x。", created: 2 };
  live.events.push(event); store.put(uid, parent.id, live);
  await learn.start(uid, { ...unpack(live, event), history: [{ role: "assistant", text: "分段复习。" }] }, true);
  await learn.alarm();
  const child = store.get(uid, derivedId(uid, parent.id, event.id));
  assert.equal(store.kind(uid, child.id), "question");
  assert.equal(child.events[0].reply.answer, "x=4。"); assert.equal(solveCount, 2);
  assert.equal((await learn.start(uid, unpack(child, child.events[0]), true)).status, 200);
  assert.equal(solveCount, 2);
});

test("a failed intent classification keeps the student answer and backs off without a second solve", async t => {
  const { learn, store, record } = setup(t);
  const item = record("列式求和。"), action = item.events[0];
  let answerCalls = 0, decisions = 0, labelCalls = 0;
  t.mock.method(globalThis, "fetch", async (url, req) => {
    if (url.endsWith("decisions")) {
      if (++decisions === 1) return new Response(null, { status: 429 });
      return Response.json(decisionBody("question"));
    }
    if (JSON.parse(req.body).text) { labelCalls++; return Response.json(responseBody(JSON.stringify(fakeLabels))); }
    answerCalls++;
    return Response.json(responseBody("先列式。"));
  });
  await learn.start(uid, unpack(item, action), true);
  await learn.alarm();
  assert.equal((await learn.status(uid, item.id, action.id)).reply.answer, "先列式。");
  let job = store.one("SELECT kind,due,failures FROM record_intents WHERE uid=? AND rid=? AND eid=''", uid, item.id);
  assert.equal(job.kind, "pending"); assert.equal(job.failures, 1); assert.ok(job.due > Date.now() / 1000);
  t.mock.method(Date, "now", () => job.due * 1000 + 1);
  await learn.alarm();
  assert.equal(store.kind(uid, item.id), "question");
  assert.deepEqual([decisions, labelCalls, answerCalls], [2, 1, 1]);
});

test("successful alarm removes the watchdog, postpones it to the true next due or wakes earlier for new work", async t => {
  const {ctx, store, learn, record} = setup(t);
  const first = record("未来要确认的合成题");
  const due = Math.floor(Date.now() / 1000) + 3600;
  store.sql.exec("UPDATE record_intents SET due=? WHERE rid=?", due, first.id);
  await learn.alarm();
  assert.equal(await ctx.storage.getAlarm(), due * 1000);
  store.sql.exec("DELETE FROM record_intents WHERE rid=?", first.id);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const remove = ctx.storage.deleteAlarm.bind(ctx.storage);
  t.mock.method(ctx.storage, "deleteAlarm", async () => { entered.resolve(); await resume.promise; return remove(); });
  const cleanup = learn.schedule();
  await entered.promise;
  const next = record("另一位学生刚提出的合成题");
  store.sql.exec("UPDATE record_intents SET due=0 WHERE rid=?", next.id);
  const arrival = learn.schedule();
  resume.resolve();
  await Promise.all([cleanup, arrival]);
  assert.ok((await ctx.storage.getAlarm()) <= Date.now());
  t.mock.method(globalThis, "fetch", async () => Response.json(decisionBody("chat")));
  await learn.alarm();
  assert.equal(store.kind(uid, next.id), "chat");
  assert.equal(await ctx.storage.getAlarm(), null);
});

test("missing credentials park remote background work, and a newly configured object resumes old records", async t => {
  const {ctx, store, record} = setup(t);
  const item = record("尚未配置时存下的题");
  const noKey = new Learning(ctx, {}, store);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json(decisionBody("chat")); });
  await noKey.alarm();
  assert.equal(calls, 0);
  assert.equal(await ctx.storage.getAlarm(), null);
  assert.equal(store.kind(uid, item.id), "pending");
  let starting;
  const restored = new Learning({...ctx, waitUntil(p) { starting = p; }}, env, store);
  await starting;
  assert.ok((await ctx.storage.getAlarm()) <= Date.now());
  await restored.alarm();
  assert.equal(calls, 1);
  assert.equal(store.kind(uid, item.id), "chat");
  assert.equal(await ctx.storage.getAlarm(), null);
});

test("one permission probe gates an entire lane across restart and all saved jobs resume after recovery", async t => {
  const {ctx, store, learn, record} = setup(t);
  const items = [record("甲"), record("乙"), record("丙")];
  let healthy = false, calls = 0, time = Date.now();
  t.mock.method(Date, "now", () => time);
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return healthy ? Response.json(decisionBody("chat")) : new Response(null, {status:calls === 1 ? 403 : 404});
  });
  await learn.alarm();
  const firstWake = await ctx.storage.getAlarm();
  assert.equal(calls, 1);
  assert.ok(firstWake >= time + 1799_000);
  const restarted = new Learning(ctx, env, store);
  await restarted.alarm();
  assert.equal(calls, 1);
  time = firstWake;
  await restarted.alarm();
  assert.equal(calls, 2);
  assert.ok((await ctx.storage.getAlarm()) >= time + 3599_000);
  time = await ctx.storage.getAlarm(); healthy = true;
  await restarted.alarm();
  assert.equal(calls, 5);
  assert.ok(items.every(item => store.kind(uid, item.id) === "chat"));
  assert.equal(await ctx.storage.getAlarm(), null);
});

test("same-page labels use one read, validate each source and retry only mismatches individually", async t => {
  const {store,learn,record}=setup(t);
  const pid=id(),second=id(),bid=id(),heading="高二数学期末试卷";
  store.putPicture(uid,pid,photos[0]);store.putPicture(uid,second,photos[1]);
  const items=[];
  for (let i=1;i<=5;i++) {
    const item=record(i===3?"八年级数学联考试卷":"求解。",{imageIds:i===5?[pid,second]:[pid]});
    item.batchSource={id:bid,page:i===4?2:1,number:String(i),paperHeading:heading,title:"学生自定义标题"};
    store.updateBody(uid,item);
    store.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=?",uid,item.id);
    store.sql.exec("UPDATE classification_jobs SET due=0 WHERE uid=? AND rid=?",uid,item.id);
    items.push(item);
  }
  const calls=[],labels={...fakeLabels,stage:"高中",grade:"高二",stageQuote:heading,
    plausibleStages:["高中"],stageBasis:"source_text",stageImage:0};
  t.mock.method(globalThis,"fetch",async (_url,{body})=>{
    const payload=JSON.parse(body),content=payload.input[0].content,material=JSON.parse(content[0].text);
    calls.push({material,count:content.length-1,effort:payload.reasoning.effort});
    if (!material.items) return Response.json(responseBody(JSON.stringify({...labels,topics:["函数"]})));
    const rows=material.items.map(({number,key})=>({...labels,number,key,topics:["数列"+number]}));
    rows[1].number="不匹配";
    return Response.json(responseBody(JSON.stringify({items:rows.reverse()})));
  });
  const run=item=>learn.label(store.one("SELECT uid,rid,due,failures FROM classification_jobs WHERE uid=? AND rid=?",uid,item.id),Date.now()+30000);
  await run(items[0]);
  assert.equal(calls.length,1);assert.equal(calls[0].count,1);assert.equal(calls[0].effort,"xhigh");
  assert.deepEqual(calls[0].material.items.map(r=>r.number),["1","2","3"]);
  assert.ok(!JSON.stringify(calls[0]).includes("学生自定义标题"));
  const saved=i=>store.get(uid,items[i].id).classification;
  assert.equal(saved(0).grade,"高二");assert.equal(saved(1),undefined);
  assert.deepEqual(saved(2).topics,["数列3"]);assert.equal(saved(2).stage,"不确定");
  assert.equal(saved(3),undefined);assert.equal(saved(4),undefined);
  await run(items[1]);
  assert.equal(calls.length,2);assert.equal(calls[1].effort,"high");
  assert.equal(calls[1].material.items,undefined);assert.deepEqual(saved(1).topics,["函数"]);
});

test("repeated invalid classification output eventually receives only one automatic attempt per day", async t => {
  const {ctx, store, learn, record} = setup(t);
  const item = record("重复失败的合成题");
  let time = Date.now(), calls = 0;
  t.mock.method(Date, "now", () => time);
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json({}); });
  for (let attempt=1; attempt<=6; attempt++) {
    await learn.alarm();
    assert.equal(calls, attempt);
    const next = await ctx.storage.getAlarm();
    assert.ok(next > time);
    if (attempt >= 5) assert.ok(next >= time + 86399_000);
    time = next;
  }
  assert.equal(store.kind(uid, item.id), "pending");
});

test("migration stops new starts while letting an accepted answer commit before export", async t => {
  const { learn, store, record, kind } = setup(t);
  const first = record("求和。"), second = record("求差。");
  kind(first, "question"); kind(second, "question");
  let finish, calls = 0;
  t.mock.method(globalThis, "fetch", () => { calls++; return new Promise(resolve => { finish = resolve; }); });
  await learn.start(uid, unpack(first, first.events[0]), true);
  const pending = learn.alarm();
  while (!finish) await tick();
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('transfer',?)", JSON.stringify({ phase: "frozen" }));
  assert.equal(learn.hasActive(), true);
  await assert.rejects(learn.start(uid, unpack(second, second.events[0]), true), { status: 503 });
  finish(Response.json(responseBody("完成。")));
  await pending;
  assert.equal(learn.hasActive(), false);
  assert.equal((await learn.status(uid, first.id, first.events[0].id)).reply.answer, "完成。");
  assert.equal(calls, 1);
});

test("follow-up images reach the model in order, stay with the saved turn and respect exercise boundaries", async t => {
  const { store, learn, record, kind } = setup(t);
  const root = id(), work = id(), otherWork = id();
  store.putPicture(uid, root, photos[0]);
  store.putPicture(uid, work, photos[1]);
  store.putPicture(other, otherWork, photos[1]);
  const item = record("原题", {imageIds:[root]});
  kind(item, "question");
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, req) => {
    calls.push(JSON.parse(req.body).input[0].content);
    return Response.json(responseBody("已结合草稿"));
  });
  async function send(fields, expected) {
    const {body, event} = append(store, item, "followup", {message:"帮我看看", ...fields});
    assert.equal((await learn.start(uid, body)).status, 202);
    await learn.alarm();
    assert.equal((await learn.status(uid, item.id, event.id)).reply.answer, "已结合草稿");
    const content = calls.at(-1);
    assert.deepEqual(content.slice(1).map(part => part.image_url), expected.map(bytes => "data:image/jpeg;base64," + bytes.toString("base64")));
    assert.match(content[0].text, /图片顺序/);
  }
  assert.throws(() => append(store, item, "followup", {imageIds:[otherWork]}));
  await send({imageIds:[work]}, photos);
  await send({}, photos);
  const {event:practice} = append(store, item, "practice", {reply:{answer:"同类题",steps:[],tip:""}});
  await send({relatedPractice:practice.id,imageIds:[work]}, photos.slice(1));
  await send({}, photos);
  const before = store.get(uid,item.id);
  assert.deepEqual(before.imageIds, [root]);
  store.remove(uid,item.id);
  store.restore(uid,item.id);
  assert.deepEqual(store.get(uid,item.id).events, before.events);
  assert.deepEqual(Buffer.from(store.picture(uid,work)), photos[1]);
});

test("intake deduplicates per student without listing records, admits three accounts and rotates two slots", async t => {
  const {ctx,store,learn} = setup(t);
  const third = "synthetic-c";
  store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,zeroblob(16),zeroblob(32))",third,third,third);
  const turns = [];
  for (const [owner,q] of [[uid,"甲"],[uid,"乙"],[other,"甲"],[third,"甲"]]) {
    const item = store.startQuestion(owner,id(),q,[]);
    assert.equal(store.startQuestion(owner,id(),q,[]).id,item.id);
    store.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=?",owner,item.id);
    store.sql.exec("DELETE FROM classification_jobs WHERE uid=? AND rid=?",owner,item.id);
    const turn=item.events[0], body=unpack(item,turn);
    assert.equal((await learn.start(owner, body,true)).status,202);
    assert.equal((await learn.start(owner, body,true)).status,202);
    turns.push({owner,item,turn});
  }
  const restart = new Learning(ctx,env,store);
  const started=[], gates=[];
  let active=0,peak=0;
  t.mock.method(globalThis,"fetch",async () => {
    peak=Math.max(peak,++active);
    started.push(store.sql.exec("SELECT uid FROM learning_jobs WHERE state='running'").toArray().map(r=>r.uid));
    await new Promise(r=>gates.push(r)); active--;
    return Response.json(responseBody("合成答案"));
  });
  const running=restart.alarm();
  while (gates.length<2) await tick();
  assert.deepEqual(new Set(started.at(-1)),new Set([uid,other]));
  const {item,turn}=turns[3];
  assert.equal((await restart.status(third,item.id,turn.id)).queuePosition,1);
  gates[0]();
  while(gates.length<3) await tick();
  assert.ok(started[2].includes(third));
  gates[1](); gates[2]();
  while(gates.length<4) await tick();
  gates[3](); await running;
  assert.equal(peak,2);
  for(const {owner,item,turn} of turns) assert.equal((await restart.status(owner,item.id,turn.id)).state,"done");
});

test("unconfirmed SSE is discarded; transient gateways get a bounded retry with one stable event/stage key", async t => {
  const {store, learn, record, kind} = setup(t);
  let outcome, calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls.push(options.headers["Idempotency-Key"]);
    if (outcome === "sse") return new Response([
      {type:"response.output_item.added", item:{id:"final",type:"message",role:"assistant",phase:"final_answer"}},
      {type:"response.output_text.delta",item_id:"final",delta:"半截预览"}
    ].map(row => "data: "+JSON.stringify(row)+"\n\n").join(""), {headers:{"content-type":"text/event-stream"}});
    if (outcome === "disconnect") throw new TypeError("synthetic disconnect");
    if (outcome === "ok") return Response.json(responseBody("唯一完整答案"));
    return Response.json({error:{code:outcome === 429 ? "insufficient_quota" : ""}}, {status:outcome});
  });
  for (const [first, second, result, reason] of [["sse","ok","done","connection"], [408,"ok","done","timeout"],
    [504,504,"failed","timeout"], ["disconnect","disconnect","failed","connection"],
    [401,null,"failed","authentication"], [429,null,"failed","quota"], ["ok",null,"done"]]) {
    const item=record("恢复条件 " + first);
    kind(item,"question");
    const event=item.events[0];
    const errors=[], ref=turnRef(uid,item.id,event.id);
    learn.onError=(key,cause)=>errors.push([key,cause,store.one("SELECT state FROM learning_jobs WHERE eid=?",event.id)?.state]);
    calls=[]; outcome=first;
    await learn.start(uid,unpack(item,event),true);
    await learn.alarm();
    if (second !== null) {
      assert.equal((await learn.status(uid,item.id,event.id)).retrying,true);
      assert.equal(store.one("SELECT preview FROM learning_jobs WHERE rid=?",item.id).preview,"");
      assert.equal(store.get(uid,item.id).events[0].reply,undefined);
      store.sql.exec("UPDATE learning_attempts SET due=0");
      outcome=second;
      await learn.alarm();
      assert.equal(calls[0],calls[1]);
    }
    assert.match(calls[0],/^[0-9a-f]{64}$/);
    assert.equal(calls.length,second === null ? 1 : 2);
    const state=await learn.status(uid,item.id,event.id);
    assert.equal(state.state,result);
    const expected=second===null ? [] : [[ref,reason,"queued"]];
    if (result==="failed") expected.push([ref,reason,"failed"]);
    assert.deepEqual(errors,expected);
    if (result === "done") assert.equal(state.reply.answer,"唯一完整答案");
  }
});

test("a seventh saved turn receives a distinct queue-full receipt and joins exactly once when a slot opens", async t => {
  const {store, learn, kind} = setup(t);
  const turns = [];
  for (let index = 0; index < 7; index++) {
    const item = store.startQuestion(uid, id(), "同学生第 " + index + " 个请求");
    kind(item, "question");
    turns.push({item, body:unpack(item, item.events[0])});
  }
  for (const {body} of turns.slice(0, 6)) await learn.start(uid, body, true);
  const seventh = turns[6];
  for (let index = 0; index < 2; index++) {
    let receipt;
    try { await learn.start(uid, seventh.body, true); } catch (error) { receipt = failure(error); }
    assert.equal(receipt?.status, 429);
    assert.equal(receipt.headers.get("Retry-After"), "2");
    const detail = await receipt.json();
    assert.equal(detail.code, "queue_full");
    assert.equal(detail.saved, true);
  }
  assert.equal(store.get(uid, seventh.item.id).events.length, 1);

  const gates = [], calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const question = JSON.parse(JSON.parse(options.body).input[0].content[0].text).question;
    calls.push(question);
    if (calls.length <= 3) await new Promise(resolve => gates.push(resolve));
    return Response.json(responseBody("已完成"));
  });
  const drain = learn.alarm();
  async function waitForCalls(count) {
    const deadline = Date.now() + 3000;
    while (calls.length < count) {
      assert.ok(Date.now() < deadline, "worker did not dispatch expected calls");
      await tick();
    }
  }
  try {
    await waitForCalls(2);
    gates[0]();
    await waitForCalls(3);
    await learn.start(uid, seventh.body, true);
    await learn.start(uid, seventh.body, true);
  } finally {
    gates.forEach(release => release());
  }
  await drain;
  assert.equal(calls.filter(q => q === seventh.item.question).length, 1);
  assert.equal((await learn.status(uid, seventh.item.id, seventh.item.id)).state, "done");
});

test("two automatic retries join one accepted turn, recovery and browser-visible results", async t => {
  const {store, learn, record, kind} = setup(t);
  const {operationReport} = await import("../src/operation-metrics.js");
  const item = record("合成操作");
  kind(item,"question");
  const event = item.events[0], body = unpack(item, event);
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => ++calls < 3
    ? Response.json({error:{code:"server_is_overloaded"}}, {status:503})
    : Response.json(responseBody("完成")));
  await learn.start(uid,body,true);
  await learn.start(uid,body,true);
  for (let run = 0; run < 3; run++) {
    store.sql.exec("UPDATE learning_attempts SET due=0");
    await learn.alarm();
  }
  assert.equal(calls,3);
  assert.equal((await learn.status(uid,item.id,event.id)).state,"done");
  for (let i = 0; i < 2; i++) learn.metrics.feedback(uid,{recordId:item.id,eventId:event.id,signal:"answer_visible"});
  learn.metrics.feedback(other,{recordId:item.id,eventId:event.id,signal:"manual_retry"});
  learn.metrics.feedback(uid,{recordId:item.id,eventId:id(),signal:"error_visible"});
  const report = JSON.parse(JSON.stringify(operationReport(store,"current",Date.now()+1)));
  assert.deepEqual(report.groups,[{action:"solve",accepted:1,unfinished:0,failed:0,successful:1,retried:1,retries:2,
    recovered:1,errorVisible:0,manualRetry:0,answerVisible:1}]);
  assert.deepEqual(report.causes,[{action:"solve",reason:"upstream_http",affected:1,failedAttempts:2}]);
  assert(!JSON.stringify(report).includes(item.id));
});

test("question acceptance persists its record and runnable task together before any model call",async t=>{
  const {store,learn,ctx}=setup(t);
  const fetcher=t.mock.method(globalThis,"fetch",()=>{throw new Error("submission called the provider");});
  const items=[];
  for(let index=0;index<6;index++) {
    const body={id:id(),question:"队列测试 "+index,imageIds:[]};
    const record=await learn.submitQuestion(uid,body);
    assert.equal((await learn.submitQuestion(uid,body)).id,record.id);
    assert.equal(learn.readStatus(uid,body.id,body.id,null,true).phase,"queued");
    items.push(record.id);
  }
  const overflow={id:id(),question:"容量已满",imageIds:[]};
  await assert.rejects(learn.submitQuestion(uid,overflow),e=>e.status===429);
  assert.equal(store.get(uid,overflow.id),null);
  assert.equal(fetcher.mock.callCount(),0);
  assert.ok(await ctx.storage.getAlarm());
  const restart=new Learning(ctx,env,store);
  assert.equal(restart.waiting().length,6);
  assert.deepEqual(restart.waiting().map(j=>j.rid),items);
});

test("saving explicit turn IDs atomically enqueues those turns and restores stored images and history without a second POST",async t=>{
  const {ctx,store,learn,record,kind}=setup(t);
  const originalPhoto=id(),extraPhoto=id();
  store.putPicture(uid,originalPhoto,photos[0]);store.putPicture(uid,extraPhoto,photos[1]);
  const item=record("求小球数量。",{imageIds:[originalPhoto]});kind(item,"question");
  const reply={answer:"先把两组相同的小球相加。",steps:[],tip:""};
  item.events[0].reply=reply;store.put(uid,item.id,item);
  const dormant={id:id(),mode:"followup",message:"只保存的旧草稿",created:2,recentRequestedAt:2};
  const follow={id:id(),mode:"followup",message:"再看这张补图。",created:3,recentRequestedAt:3,imageIds:[extraPhoto]};
  const practice={id:id(),mode:"practice",created:4,recentRequestedAt:4};
  item.events.push(dormant,follow,practice);
  const save=api=>api.saveRequestedTurns(uid,item.id,item,follow.id+","+practice.id);
  save(learn);const restart=new Learning(ctx,env,store);save(restart);
  assert.equal(store.one("SELECT count(*) AS n FROM learning_jobs").n,2);
  assert.equal(restart.readStatus(uid,item.id,dormant.id,null).state,"interrupted");
  const calls=[];
  t.mock.method(globalThis,"fetch",async(_,init)=>{
    const req=JSON.parse(init.body),parts=req.input[0].content,input=JSON.parse(parts[0].text);
    calls.push(input.mode);
    assert.ok(input.history.some(turn=>turn.text===reply.answer));
    if(input.mode==="practice") return Response.json(responseBody(JSON.stringify({question:"有两组各 4 个球，一共几个？",referenceAnswer:"8 个",gradingCriteria:"算式和总数"})));
    assert.equal(input.message,follow.message);
    assert.deepEqual(parts.slice(1).map(p=>p.image_url),photos.map(p=>"data:image/jpeg;base64,"+p.toString("base64")));
    return Response.json(responseBody("补图中每组有四个球。"));
  });
  await restart.alarm();
  assert.deepEqual(calls.sort(),["followup","practice"]);
  save(restart);
  const cached=await restart.start(uid,unpack(item,follow),true);
  assert.equal(cached.status,200);assert.equal(cached.data.answer,"补图中每组有四个球。");
  assert.equal(store.one("SELECT count(*) AS n FROM learning_jobs").n,0);
  assert.equal(restart.readStatus(uid,item.id,dormant.id,null).state,"interrupted");
});

test("a rejected multi-turn snapshot rolls back every new turn and job; delayed snapshot cannot request a newer attempt",t=>{
  const {learn,store,record,kind}=setup(t);
  const original=record("合成题。");kind(original,"question");
  const item=structuredClone(original);
  const turn=()=>({id:id(),mode:"followup",message:"请再解释。",created:3,recentRequestedAt:3});
  const [first,second]=[turn(),turn()];item.events.push(first,second);
  for (const bad of ["",id(),first.id+","+first.id,Array.from({length:7},id).join(",")]) {
    assert.throws(()=>learn.saveRequestedTurns(uid,item.id,item,bad),{status:400});
    assert.deepEqual(store.get(uid,item.id).events,original.events);
  }
  second.message=" ";assert.throws(()=>learn.saveRequestedTurns(uid,item.id,item,first.id+","+second.id),{status:400});
  assert.equal(store.one("SELECT COUNT(*) AS n FROM learning_jobs").n,0);
  assert.deepEqual(store.get(uid,item.id).events,original.events);second.message="请继续。";
  second.reply={answer:"本地未确认的答案",steps:[],tip:""};
  assert.throws(()=>learn.saveRequestedTurns(uid,item.id,item,second.id),{status:409});
  assert.deepEqual(store.get(uid,item.id).events,original.events);delete second.reply;
  const newer=structuredClone(item);newer.events.at(-1).recentRequestedAt++;
  store.put(uid,item.id,newer);
  assert.throws(()=>learn.saveRequestedTurns(uid,item.id,item,first.id+","+second.id),{status:409});
  assert.equal(store.one("SELECT COUNT(*) AS n FROM learning_jobs").n,0);
  const regular=[turn(),turn(),turn(),turn(),turn()];
  const full=structuredClone(original);full.events.push(...regular);
  learn.saveRequestedTurns(uid,item.id,full,regular.map(t=>t.id).join(","));
  const extra=[turn(),turn()];const pending=structuredClone(full);pending.events.push(...extra);
  assert.throws(()=>learn.saveRequestedTurns(uid,item.id,pending,extra.map(t=>t.id).join(",")),{status:429});
  assert.equal(store.one("SELECT COUNT(*) AS n FROM learning_jobs").n,5);
  assert.ok(!store.get(uid,item.id).events.some(t=>extra.some(e=>e.id===t.id)));
});

test("an open slot wakes for a retry while the other answer remains blocked", async t => {
  const {learn,store,record,kind} = setup(t);
  const blocked=record("hold"), retry=record("retry");
  for (const item of [blocked,retry]) {
    kind(item,"question");
    await learn.start(uid,unpack(item,item.events[0]),true);
  }
  const due = Date.now()+40;
  store.sql.exec("INSERT INTO learning_attempts VALUES(?,?,?,?,?)",uid,retry.id,retry.events[0].id,1,due);
  const gate=Promise.withResolvers(), woke=Promise.withResolvers();
  const times=[];
  t.mock.method(globalThis,"fetch",async () => {
    times.push(Date.now());
    if (times.length===1) await gate.promise;
    else woke.resolve();
    return Response.json(responseBody("已完成"));
  });
  const done=learn.alarm();
  let timeout;
  try {
    await Promise.race([woke.promise,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error("missed deadline")),1100);})]);
    assert.ok(times[1]>=due && times[1]-due<1000);
  } finally { clearTimeout(timeout); gate.resolve(); await done; }
  assert.equal(times.length,2);
  assert.equal(store.get(uid,retry.id).events.filter(e=>e.reply).length,1);
});

test("large notebook list is compact and updates only changed records in the same account", t => {
  const {store,record,kind}=setup(t);
  const rows = Array.from({length:81},(_,i)=>{
    const item = record("题"+i);
    kind(item,"question");
    item.events[0].reply={answer:"隐藏正文",steps:[],tip:""};
    store.sql.exec("UPDATE records SET body=? WHERE uid=? AND id=?",JSON.stringify(item),uid,item.id);
    return item;
  });
  const initial = store.index(uid,"v1",null);
  assert.equal(initial.records.length,81);
  assert.ok(initial.records.every(i=>i.summaryOnly));
  assert.doesNotMatch(JSON.stringify(initial),/隐藏正文/);
  assert.equal(store.list(uid,rows[0].id)[0].events[0].reply.answer,"隐藏正文");
  assert.equal(store.list(other,rows[0].id).length,0);
  assert.throws(()=>store.put(uid,initial.records[0].id,initial.records[0]));
  const changed = rows[1];
  changed.known=true;
  store.sql.exec("UPDATE records SET body=? WHERE uid=? AND id=?",JSON.stringify(changed),uid,changed.id);
  store.sql.exec("DELETE FROM records WHERE uid=? AND id=?",uid,rows[2].id);
  const delta = store.index(uid,"v2","v1");
  assert.deepEqual(delta.records.map(row=>row.id),[changed.id]);
  assert.deepEqual(delta.removed,[rows[2].id]);
  assert.equal(store.index(uid,"v2","cold").records.length,80);
});
