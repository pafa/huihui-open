import assert from 'node:assert/strict';
import test from 'node:test';
import {beginLoading, loadStylesheet} from '../web/loading.js';

function area(motion = true) {
  const reveals = [];
  const attrs = new Map();
  return {attrs, reveals, animate:(frames, options) => reveals.push(options.duration),
    ownerDocument:{defaultView:{matchMedia:() => ({matches:motion})}},
    setAttribute:(name, value) => attrs.set(name, value), removeAttribute:name => attrs.delete(name)};
}

test('fast content never flashes a placeholder, status, or reveal', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const region = area(), status = {textContent:''};
  let placeholders = 0;
  const done = beginLoading(region,{placeholder:() => placeholders++, status, message:'读取中'});
  t.mock.timers.tick(50);
  done({reveal:true});
  t.mock.timers.tick(2000);
  assert.equal(placeholders,0);
  assert.equal(status.textContent,'');
  assert.equal(region.attrs.has('aria-busy'),false);
  assert.deepEqual(region.reveals,[]);
});

test('only the latest read owns its timers and can release the busy state', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const region = area(), status = {textContent:''};
  const first = beginLoading(region,{status,message:'旧请求'});
  t.mock.timers.tick(140);
  let placeholders = 0;
  const last = beginLoading(region,{placeholder:() => placeholders++,status,message:'新请求'});
  first({reveal:true});
  assert.equal(region.attrs.get('aria-busy'),'true');
  t.mock.timers.tick(149);
  assert.equal(placeholders,0);
  t.mock.timers.tick(1);
  assert.equal(placeholders,1);
  t.mock.timers.tick(849);
  assert.equal(status.textContent,'');
  t.mock.timers.tick(1);
  assert.equal(status.textContent,'新请求');
  last({reveal:true});
  assert.equal(status.textContent,'');
  assert.deepEqual(region.reveals,[100]);
  last({reveal:true});
  assert.deepEqual(region.reveals,[100]);
});

test('reduced motion keeps slow results static', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const region = area(false);
  let visible = false;
  const done = beginLoading(region, {placeholder:() => { visible = true; }});
  t.mock.timers.tick(200);
  done({reveal:true});
  assert.ok(visible);
  assert.deepEqual(region.reveals,[]);
});

test('concurrent views share a stylesheet request and can retry after a failure', async t => {
  const links = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {configurable:true, value:{
    createElement:() => ({remove() { this.removed = true; }}), head:{append:link => links.push(link)}
  }});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  });
  const url = new URL('https://example.test/review.css');
  const first = loadStylesheet(url);
  assert.equal(loadStylesheet(url.href),first);
  assert.equal(links.length,1);
  links[0].onerror();
  await assert.rejects(first);
  assert.ok(links[0].removed);
  const second = loadStylesheet(url);
  assert.equal(links.length,2);
  links[1].onload();
  await second;
  assert.equal(loadStylesheet(url),second);
});
