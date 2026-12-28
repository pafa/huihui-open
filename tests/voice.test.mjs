import test from "node:test";
import assert from "node:assert/strict";
import {cue,insertSpeech,initVoice} from "../web/voice.js";

test("spoken cues only resolve indexed steps, paragraph and equation independently",()=>{
  const a={key:"段1",step:2}, b={key:"段2"}, c={key:"式2"}, d={key:"段12"};
  const index=[a,b,c,d];
  assert.equal(cue("第二步怎么来的",index),a);
  assert.equal(cue("第 2 段",index),b);
  assert.equal(cue("先看第一段，再看第二个式子",index),c);
  assert.equal(cue("第十二段",index),d);
  for (const absent of ["第九段","式2","2+3=5",'<script>','第1个式子']) assert.equal(cue(absent,index),undefined);
});
test("dictation edits only the selected range and never silently truncates a formula",()=>{
  assert.equal(insertSpeech("甲乙丙","第二步",1,2,5),"甲第二步丙");
  assert.equal(insertSpeech("甲乙丙","第二步",1,2,4),null);
  assert.equal(insertSpeech("x=3"," 或 x=-3",3,3,8000),"x=3 或 x=-3");
});
test("a distinctive quoted phrase can follow the explanation without ambiguous jumps",()=>{
  const a={key:"段1",text:"用平方差公式分解"}, b={key:"段2",text:"乘积为零时不能将两边相除"};
  assert.equal(cue("这里用平方差公式",[a,b]),a);
  assert.equal(cue("平方差公式",[a,b,{...a,key:"段3"}]),undefined);
});

test("disabled dictation and calling ignore clicks before requesting microphone access", t => {
  const hooks = new Map();
  const page = {body:{classList:{contains:() => false}}, getElementById:() => ({}),
    addEventListener:(type, listener) => hooks.set(type,listener)};
  for (const [name, value] of Object.entries({document:page,window:new EventTarget()})) {
    const original = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(() => original ? Object.defineProperty(globalThis,name,original) : delete globalThis[name]);
  }
  const touched = t.mock.fn(() => { throw new Error("voice controls should not be opened"); });
  initVoice({userId:"synthetic",detail:{},isCurrent:()=>true,record:touched});
  for (const attr of ["data-dictate","data-call"]) {
    const button = {matches:selector=>selector.includes(attr),hasAttribute:name=>name===attr};
    hooks.get("click")({target:{closest:()=>button}});
  }
  assert.equal(touched.mock.callCount(),0);
});
