import assert from "node:assert/strict";
import test from "node:test";
import {configured, chatAnswer} from "../src/compatible.js";
import {decide, modelOutput} from "../src/learning-model.js";
import {OperationMetrics} from "../src/operation-metrics.js";
import {Voice, voiceEnabled} from "../src/voice.js";

const profile = {HUIHUI_OPEN_PROVIDER:"compatible", HUIHUI_BASE_URL:"https://api.example.test/v1/",
  HUIHUI_MODEL:"org/model:7b", HUIHUI_API_KEY:"synthetic"};
const env = {HUIHUI_OPEN_PROVIDER:"compatible", HUIHUI_CHAT_CONFIG:JSON.stringify(profile), OPENAI_API_KEY:"native-only"};
const result = content => ({choices:[{message:{role:"assistant", content}, finish_reason:"stop"}]});

test("custom endpoints receive only the dedicated key for text, intent and lazy batch images", async t => {
  const calls = [];
  const service = new OperationMetrics({sql:{exec(){}}}).meter(env, "test", "solve");
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url, "https://api.example.test/v1/chat/completions");
    assert.equal(opts.headers.Authorization, "Bearer synthetic");
    assert.equal(opts.redirect, "manual");
    const data = await new Response(opts.body).json();
    calls.push(data);
    return Response.json(result(calls.length === 2 ? '{"kind":"question"}' : "答案是 4。"));
  });
  assert.equal(await modelOutput(service, "teach", {question:"2+2"}, []), "答案是 4。");
  assert.equal(await decide(service, "2+2", [], ""), "question");
  const original = new Uint8Array(49155).fill(7);
  await modelOutput(service, "photo", {}, [() => original], {streamImages:true});
  await modelOutput(service, "photo", {}, [original]);
  assert.deepEqual(calls[2], calls[3]);
  assert.equal(calls[0].model, profile.HUIHUI_MODEL);
  assert.equal(typeof calls[0].messages[1].content, "string");
  assert.match(calls[1].messages[0].content, /JSON Schema/);
  assert.equal(calls[2].messages[1].content[1].image_url.url, "data:image/jpeg;base64,"+Buffer.from(original).toString("base64"));
});

test("a missing or invalid custom setting never triggers native API or voice", async t => {
  const network = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected request"); });
  const broken = [{HUIHUI_API_KEY:""}, {HUIHUI_MODEL:"bad\nmodel"},
    {HUIHUI_BASE_URL:"http://localhost:9999"}, {HUIHUI_BASE_URL:"https://user@api.example.test/v1"},
    {HUIHUI_OPEN_PROVIDER:"openai"}, {extra:true}];
  for (const patch of [{HUIHUI_OPEN_PROVIDER:undefined}, {HUIHUI_OPEN_PROVIDER:"offline"},
    {HUIHUI_CHAT_CONFIG:"malformed"}, {HUIHUI_CHAT_CONFIG:undefined, ...profile},
    ...broken.map(fields => ({HUIHUI_CHAT_CONFIG:JSON.stringify({...profile,...fields})}))]) {
    assert.equal(configured({...env, ...patch}), false);
    await assert.rejects(modelOutput({...env, ...patch}, "test", {}, []), {modelCategory:"not_configured"});
  }
  await assert.rejects(new Voice().run("dictate", {}, null, "test", env), {status:503});
  assert.equal(network.mock.callCount(), 0);
});

test("finish reason and nested schemas are verified before the application sees an answer", () => {
  const schema = {type:"array", items:{type:"integer"}};
  assert.equal(chatAnswer(result("[3]"), schema), "[3]");
  assert.equal(chatAnswer(result("[false]"), schema), null);
  const short = result("partial");
  short.choices[0].finish_reason = "length";
  assert.equal(chatAnswer(short), null);
});

test("voice capability is opt-in and never inferred from a leftover key", () => {
  for (const provider of [undefined,"offline","compatible","codex"]) {
    assert.equal(voiceEnabled({...env, HUIHUI_OPEN_PROVIDER:provider}), false);
  }
  assert.equal(voiceEnabled({HUIHUI_OPEN_PROVIDER:"openai"}), false);
  assert.equal(voiceEnabled({HUIHUI_OPEN_PROVIDER:"openai", OPENAI_API_KEY:"synthetic"}), true);
});

test("changing providers never sends a stale credential to the replacement endpoint", async t => {
  const next = {...profile, HUIHUI_BASE_URL:"https://next.example.test/v2", HUIHUI_API_KEY:"second"};
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push([url, opts.headers.Authorization]);
    return Response.json(result("ok"));
  });
  const meter = new OperationMetrics({sql:{exec(){}}});
  for (const [bundle, stale] of [[profile, next], [next, profile]]) {
    const config = {...env, ...stale, HUIHUI_CHAT_CONFIG:JSON.stringify(bundle)};
    await modelOutput(meter.meter(config,"case","solve"), "teach", {}, []);
  }
  assert.deepEqual(calls, [
    ["https://api.example.test/v1/chat/completions", "Bearer synthetic"],
    ["https://next.example.test/v2/chat/completions", "Bearer second"],
  ]);
});
