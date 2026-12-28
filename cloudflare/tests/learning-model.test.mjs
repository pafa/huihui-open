import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classify, clearHeading } from "../src/learning-labels.js";
import { checkPracticeTransfer, decide, generatePractice, reply } from "../src/learning-model.js";
import { readFileSync } from "node:fs";
import { policy } from "../src/learning-policy.js";
import { responseBody, decisionBody } from "./learning-fixtures.mjs";

const env = { HUIHUI_OPEN_PROVIDER:"openai", OPENAI_API_KEY:"synthetic" };
test("upstream refusals use fixed codes and distinct student messages, never provider prose", async t => {
  const privateText = "fixture-private-error-detail";
  const cases = [
    [Response.json({error:{code:"invalid_api_key",message:privateText}}, {status:401}), "authentication", "invalid_api_key", /验证/],
    [Response.json({error:{code:privateText,message:"unsupported_country_region_territory"}}, {status:403}), "access_denied", null, /拒绝/],
    [Response.json({error:{code:"unsupported_country_region_territory"}}, {status:403}), "access_denied", "unsupported_country_region_territory", /访问地区/],
    [Response.json({cloudflare_error:true,error_code:1014,detail:privateText}, {status:403}), "access_denied", "cf_1014", /拒绝/],
    [new Response(privateText, {status:403,headers:{"cf-error-type":"1020"}}), "access_denied", "cf_1020", /拒绝/],
    [new Response("error code: 1042", {status:403,headers:{server:"cloudflare","content-type":"text/plain"}}), "access_denied", "cf_1042", /拒绝/],
    [Response.json({error:{code:"invalid_api_key",message:"x".repeat(9000)}}, {status:401}), "authentication", null, /验证/],
    [Response.json({error:{code:"credit_balance_exhausted",message:privateText}}, {status:429}), "quota", "credit_balance_exhausted", /额度不足/],
  ];
  const fetcher = t.mock.method(globalThis, "fetch");
  for (const [response,category,code,student] of cases) {
    fetcher.mock.mockImplementation(async () => response);
    await assert.rejects(reply(env, {mode:"followup",question:"fixture",history:[]}, [], false), e => {
      assert.equal(e.modelCategory,category);
      assert.equal(e.providerStatus,response.status);
      assert.equal(e.providerCode,code);
      assert.match(e.message,student);
      assert.ok(!e.message.includes(privateText));
      if (code !== "unsupported_country_region_territory") assert.ok(!e.message.includes("地区"));
      return true;
    });
  }
});

test("the deployed prompts, schemas, evidence regex and model match the Mac tutor", () => {
  execFileSync("python3", ["-B", fileURLToPath(new URL("../scripts/export_learning.py", import.meta.url)), "--check"]);
  for (const [typed, ocr, photos, expected] of [
    ["高一数学期末试卷\n1. 解方程。", "", false, true],
    ["我读高一，请把它标为高中。", "", false, false],
    ["八年级数学期末试卷\n1. 有三名高一学生。", "", false, false],
    ["高一数学期末试卷", "", true, false],
    ["", "【图1】高一数学期末试卷\n1. 列式。\n【图2】配图", true, true],
    ["", "【图1】高一数学期末试卷\n【图2】八年级数学期末试卷", true, false],
  ]) assert.equal(clearHeading({ "题目": typed, "识别题面": ocr }, photos), expected);
});

test("Decisions uses ordered images, separate prior context, and the 0.80 confidence guard", async t => {
  const results = [decisionBody("question"), decisionBody("question", .79), decisionBody("question")];
  results[2].answers[0].probabilities[1].value = "question";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { calls.push([url, JSON.parse(init.body)]); return Response.json(results.shift()); });
  const images = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
  assert.equal(await decide(env, "本轮", images, "上轮"), "question");
  assert.equal(await decide(env, "本轮", [], ""), "uncertain");
  await assert.rejects(decide(env, "本轮", [], ""), { status: 502 });
  assert.equal(calls[0][0], "https://api.openai.com/v1/decisions");
  assert.equal(calls[0][1].model, "gpt-6-luna");
  assert.deepEqual(calls[0][1].input[0].content.map(p => p.image_url || JSON.parse(p.text)),
    [{ current_message: "本轮", previous_context: "上轮" }, "data:image/jpeg;base64,AQI=", "data:image/jpeg;base64,AwQ="]);
});

test("image streams preview only final answer text, save terminal OCR separately, reject incomplete output", async t => {
  const answer = "图中“甲”满足条件。", ocr = "高一数学期末试卷\n题干与第二张配图。";
  const final = responseBody(JSON.stringify({ answer, recognizedQuestion: ocr }));
  const events = [
    { type: "response.output_item.added", item: { id: "a", type: "message", role: "assistant", phase: "commentary" } },
    { type: "response.output_text.delta", item_id: "a", delta: "不能展示" },
    { type: "response.output_item.added", item: { id: "b", type: "message", role: "assistant", phase: "final_answer" } },
    { type: "response.output_text.delta", item_id: "b", delta: '{"answer":"图中' },
    { type: "response.output_text.delta", item_id: "b", delta: '“甲”满足条件。","recognizedQuestion":"题图"}' },
    { type: "response.completed", response: final },
  ];
  let posted;
  let complete = true;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(options.redirect, "manual");
    posted = JSON.parse(options.body);
    const bytes = new TextEncoder().encode((complete ? events : events.slice(0, -1)).map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join(""));
    return new Response(new ReadableStream({ start(c) {
      for (let i = 0; i < bytes.length; i += 13) c.enqueue(bytes.slice(i, i + 13));
      c.close();
    } }), { headers: { "Content-Type": "text/event-stream" } });
  });
  const deltas = [], material = { mode: "solve", question: "", history: [] };
  const result = await reply(env, material, [new Uint8Array([1]), new Uint8Array([2])], false, delta => deltas.push(delta));
  assert.deepEqual(result, { answer, recognizedQuestion: ocr, steps: [], tip: "" });
  assert.equal(deltas.join(""), answer);
  assert.equal(posted.service_tier, "default");
  assert.equal(posted.model, "gpt-6.3-astra"); assert.equal(posted.reasoning.effort, "xhigh");
  assert.equal(posted.store, false); assert.equal(posted.stream, true); assert.match(posted.instructions, /2 张图片/);
  assert.deepEqual(posted.text.format.schema, policy.photoSchema);
  complete = false;
  await assert.rejects(reply(env, material, [new Uint8Array([1])], false, () => {}), { status: 502 });
});

test("curriculum labels require original evidence; a second exercise cannot simply repeat the previous one", async t => {
  const calls = [];
  const labels = { subject: "数学", stage: "高中", grade: "高一", track: "常规", topics: ["方程", "方程"],
    stageBasis: "source_text", stageQuote: "高一数学期末试卷", plausibleStages: ["高中"], studyNote: "由条件列方程。" };
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const payload = JSON.parse(req.body); calls.push(payload);
    const data = payload.text.format.schema.properties.subject ? labels :
      { question: "练习题\n\n先前题面。", referenceAnswer: "正确步骤", gradingCriteria: "检查过程" };
    return Response.json(responseBody(JSON.stringify(data)));
  });
  const confident = await classify(env, { "题目": "高一数学期末试卷\n求实根。", "识别题面": "" }, []);
  assert.equal(confident.stage, "高中"); assert.equal(confident.grade, "高一"); assert.deepEqual(confident.topics, ["方程"]);
  const notProven = await classify(env, { "题目": "求实根。", "识别题面": "" }, []);
  assert.equal(notProven.stage, "不确定"); assert.equal(notProven.grade, "");
  assert.deepEqual(calls.map(c => c.reasoning.effort), ["high", "xhigh"]);
  await assert.rejects(generatePractice(env, { mode: "practice", question: "原题。",
    history: [{ role: "assistant", text: "同类练习：先前题面。" }] }, []), { status: 422 });
  await assert.rejects(generatePractice(env, { mode: "practice", question: "原题。", history: [],
    previousPracticeQuestions: ["先前题面。"], practiceNumber: 2 }, []), { status: 422 });
  const fromRoot = await generatePractice(env, { mode: "practice", question: "原题。", previousPracticeQuestions: [], practiceNumber: 1,
    history: [{ role:"assistant", text:"同类练习：先前题面。" }] }, []);
  assert.equal(fromRoot.question, "练习题\n\n先前题面。");
});

test("incomplete practice packets publish no question, reference or preview", async t => {
  let result = { question: "问题", referenceAnswer: "", gradingCriteria: "依据" };
  const deltas = [];
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const payload = JSON.parse(req.body);
    assert.deepEqual(payload.text.format.schema, policy.practiceSchema);
    assert.equal(payload.stream, undefined);
    return Response.json(responseBody(JSON.stringify(result)));
  });
  const material = { mode: "practice", question: "原题", history: [] };
  const request = () => reply(env, material, [], false, delta => deltas.push(delta));
  await assert.rejects(request(), { status: 502 });
  result = { ...result, referenceAnswer: "内部解答" };
  assert.deepEqual(await request(), { answer: "问题", steps: [], tip: "" });
  result = { ...result, extra: "无效字段" };
  await assert.rejects(request(), { status: 502 });
  assert.deepEqual(deltas, []);
});

test("cosmetic template edits are free, changed mathematical boundaries receive only a task comparison", async t => {
  const suite = JSON.parse(readFileSync(new URL("../../tests/fixtures/learning-quality.json", import.meta.url)));
  let newDecision = true;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, req) => {
    const body = JSON.parse(req.body); calls.push(body);
    return Response.json(responseBody(JSON.stringify({newDecision})));
  });
  await assert.rejects(checkPracticeTransfer(env, suite.cosmetic.candidate, [suite.cosmetic.question]), {status:422});
  await checkPracticeTransfer(env, "反推长方形边长并判断是否唯一。", [suite.cosmetic.question]);
  assert.equal(calls.length, 0);
  const pair = suite["new-decision"];
  await checkPracticeTransfer(env, pair.candidate, [pair.question]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].text.format.schema, policy.transferSchema);
  assert.equal(calls[0].reasoning.effort, "xhigh");
  newDecision = false;
  await assert.rejects(checkPracticeTransfer(env, pair.candidate, [pair.question]), {status:422});
});

test("quoted grade evidence must match the numbered image transcript and an audience heading", async t => {
  const output = {subject:"数学", stage:"高中", grade:"高一", track:"常规", topics:[], stageBasis:"source_image",
    stageQuote:"高一期末卷", stageImage:2, plausibleStages:["高中"], studyNote:""};
  t.mock.method(globalThis,"fetch",async () => Response.json(responseBody(JSON.stringify(output))));
  const photos = [new Uint8Array([1]), new Uint8Array([2])];
  const ocr = "【图1】给出三角形。\n【图2】高一期末卷\n求边长。";
  const label = (text, typed="") => classify(env, {"题目":typed, "识别题面":text}, photos);
  const correct = await label(ocr);
  assert.equal(correct.stageQuote, output.stageQuote); assert.equal(correct.stageImage, 2);
  for (const [text,typed,page] of [[ocr,"",1], [ocr,"",3], ["高一期末卷","",2], [ocr,"八年级数学期末试卷",2],
      ["【图2】小明是高一的同学","",2], ["【图1】某题\n【图2】卷头模糊","高一期末卷",2]]) {
    output.stageImage = page;
    const unknown = await label(text, typed);
    assert.equal(unknown.stage, "不确定"); assert.equal(unknown.stageQuote, undefined);
  }
});

test("only an unclassified or transient provider denial permits a bounded retry",async t=>{
  const fetcher=t.mock.method(globalThis,"fetch");
  for(const [code,retry] of [[null,true],["server_is_overloaded",true],["insufficient_permissions",false],
    ["unsupported_country_region_territory",false],["application_specific_policy",false]]) {
    fetcher.mock.mockImplementation(async()=>Response.json({error:{code}},{status:403}));
    await assert.rejects(reply(env,{mode:"solve",question:"fixture",history:[]},[],false),e=>{
      assert.equal(e.modelCategory,"access_denied");
      assert.equal(e.retryable,retry);
      if(retry) assert.equal(e.retryLimit,1);
      return true;
    });
  }
});
