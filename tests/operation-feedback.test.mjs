import test from 'node:test';
import assert from 'node:assert/strict';
import {operationFeedback} from '../web/operation-feedback.js';
import {updatePracticeLinks} from '../web/study.js';

test('counts foreground presentation once and separates it from an explicit retry', async t => {
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  t.after(() => {
    for (const key of ['document','IntersectionObserver','fetch']) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  });
  let viewportChanged, current = true;
  globalThis.document = {hidden:false};
  globalThis.IntersectionObserver = class {
    constructor(fn) { viewportChanged = fn; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const reports = [];
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/operations/feedback');
    assert.equal(options.headers['X-Notebook-User'], 'fixture');
    reports.push(JSON.parse(options.body));
    return Response.json({ok:true});
  };
  const error = {dataset:{retry:'turn'},isConnected:true};
  const answer = {dataset:{explanation:'turn'},isConnected:true};
  const panel = {querySelectorAll:() => [error, answer],contains:el => el.isConnected};
  const report = operationFeedback('fixture', () => current);
  const display = el => viewportChanged([{target:el,isIntersecting:true,intersectionRect:{width:80,height:32}}]);
  report.observe(panel, 'question');
  document.hidden = true;
  display(error);
  assert.equal(reports.length, 0);
  document.hidden = false;
  display(error);
  display(error);
  report.enqueue('question','turn','manual_retry');
  display(answer);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports.map(x => x.signal), ['error_visible','manual_retry','answer_visible']);
  assert.deepEqual(Object.keys(reports[0]).sort(), ['eventId','recordId','signal']);
  report.observe(panel,'question');
  display(answer);
  current = false;
  report.enqueue('different','turn','manual_retry');
  await report.flush();
  assert.equal(reports.length, 3);
});

test('the original page observes a generated-practice error inserted after its initial render', async t => {
  const observed = new Set();
  let visible;
  const reports = [];
  for (const [key, value] of Object.entries({
    document:{hidden:false},
    IntersectionObserver:class {
      constructor(callback) { visible = callback; }
      observe(node) { observed.add(node); }
      unobserve(node) { observed.delete(node); }
      disconnect() { observed.clear(); }
    },
    fetch:async (_, request) => { reports.push(JSON.parse(request.body)); return Response.json({ok:true}); }
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  const button = {dataset:{practiceError:'exercise'},isConnected:true};
  let inserted = false;
  const entry = {
    ownerDocument:{activeElement:null}, contains:() => false,
    set innerHTML(html) { inserted = html.includes('data-practice-error'); },
    querySelector:() => inserted ? button : null
  };
  const panel = {querySelectorAll:() => inserted ? [button] : [],contains:node => node === button};
  const feedback = operationFeedback('fixture', () => true);
  feedback.observe(panel,'original');
  assert.equal(observed.size,0);
  updatePracticeLinks(entry,'<button data-practice-error="exercise">重试生成</button>',panel,'original',feedback);
  assert.ok(observed.has(button));
  visible([{target:button,isIntersecting:true,intersectionRect:{width:80,height:32}}]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports,[{recordId:'original',eventId:'exercise',signal:'error_visible'}]);
});

test('recovered batch receipt keeps the observed delay and elapsed time across a page reload',async t=>{
  const start=Date.now(), key='test-timing';
  const body={batchId:'fixture',startedAt:start,signal:'batch_result_visible',mode:'returned',elapsedMs:null};
  const data=new Map([[key,JSON.stringify([['run',{body,queued:start-30000}]])]]);
  const calls=[];
  for (const [name,value] of Object.entries({
    sessionStorage:{getItem:k=>data.get(k),removeItem:k=>data.delete(k),setItem:(k,v)=>data.set(k,v)},
    fetch:async(_,r)=>{calls.push(JSON.parse(r.body));return Response.json({ok:true});}
  })) {
    const previous=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
    t.after(()=>previous?Object.defineProperty(globalThis,name,previous):delete globalThis[name]);
  }
  const feedback=operationFeedback('user',()=>true,key);
  await feedback.flush();await feedback.flush();
  assert.equal(calls.length,1);assert.ok(calls[0].deliveryLagMs>=30000);assert.equal(calls[0].mode,'returned');
  assert.equal(data.has(key),false);
});
