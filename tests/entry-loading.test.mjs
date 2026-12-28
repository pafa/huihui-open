import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';

function element() {
  const classes = new Set();
  return Object.assign(new EventTarget(), {
    hidden:true, textContent:'', children:[],
    classList:{add:name=>classes.add(name), remove:name=>classes.delete(name), contains:name=>classes.has(name)},
    setAttribute() {}, removeAttribute() {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; this.textContent = ''; },
    querySelector() { this.link ??= element(); return this.link; },
    querySelectorAll() { return []; }
  });
}

// Exercise the real entry module without account data or a browser dependency.
let pageId = 0;
async function entry(t, {hash='', search=''} = {}) {
  const nodes = new Map();
  function node(key) {
    if (!nodes.has(key)) nodes.set(key, element());
    return nodes.get(key);
  }
  const document = Object.assign(new EventTarget(), {
    body:element(), createElement:element, getElementById:node, querySelector:node
  });
  const starts = [element(),element()].map(link=>Object.assign(link,{firstChild:{}}));
  node('landing').querySelectorAll = selector=>selector==='.landing-start' ? starts : [];
  const window = new EventTarget();
  const lookups = [];
  const fetch = (url, options) => {
    assert.equal(url, '/api/session');
    assert.equal(options.cache, 'no-store');
    return new Promise(resolve => {
      lookups.push((data, status = 200) => resolve(Response.json(data, {status})));
    });
  };
  const browser = {document, window, fetch, location:{pathname:'/', hash, search}, BroadcastChannel:EventTarget};
  for (const [key,value] of Object.entries(browser)) {
    const original = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
    t.after(() => {
      if (original) Object.defineProperty(globalThis,key,original);
      else delete globalThis[key];
    });
  }
  await import('../web/entry.js?test-page=' + ++pageId);
  return {node, lookups, window};
}

const guest = {userId:null, configured:true};

test('the initial HTML has no visible guest header or competing startup copy', async () => {
  const html = await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  const header = html.match(/<header\b[^>]*class="site-header"[^>]*>/)?.[0];
  const boot = html.match(/<(?:p|div)\b[^>]*id="boot"[^>]*>\s*<\//)?.[0];
  assert.match(header ?? '',/\bhidden\b/);
  assert.match(boot ?? '',/\bhidden\b/);
});

test('unknown identity stays neutral and retries a failed lookup in place', async t => {
  const {node,lookups} = await entry(t);
  assert.equal(lookups.length,1);
  assert.ok(node('.site-header').hidden && node('landing').hidden && node('app-nav').hidden);
  lookups.shift()({},503);
  await settle();
  const retry = node('boot').children.at(-1);
  assert.equal(retry.textContent,'重试');
  retry.dispatchEvent(new Event('click'));
  assert.equal(lookups.length,1);
  lookups.shift()(guest);
  await settle();
  assert.ok(node('boot').hidden && node('app-nav').hidden);
  assert.ok(!node('landing').hidden && !node('.site-header').hidden);
});

test('a logout from another tab invalidates an older in-flight identity', async t => {
  const {node,lookups,window} = await entry(t,{hash:'#book'});
  const old = lookups.shift();
  const draftCycle = 'a'.repeat(32);
  window.dispatchEvent(Object.assign(new Event('storage'), {
    key:'shiti.session.notice', newValue:JSON.stringify({type:'logout',userId:'synthetic',draftCycle})
  }));
  assert.equal(lookups.length,1);
  lookups.shift()(guest);
  await settle();
  old({userId:'synthetic',draftCycle,configured:true});
  await settle();
  assert.ok(!node('login').hidden && !node('.site-header').hidden);
  assert.ok(node('app-nav').hidden && node('boot').hidden);
});

test('the public overview stays readable with the identity service offline', async t => {
  const {node,lookups} = await entry(t,{search:'?about'});
  assert.ok(!node('landing').hidden && !node('.site-header').hidden);
  lookups.shift()({},503);
  await settle();
  assert.ok(node('boot').hidden && node('app-nav').hidden);
  assert.equal(node('guest-nav').querySelector('a').href,'/#login');
});

test('both overview calls to action follow the confirmed identity', async t => {
  const {node,lookups} = await entry(t,{search:'?about'});
  const links = node('landing').querySelectorAll('.landing-start');
  assert.equal(links.length,2);
  for (const link of links) assert.equal(link.href,'/#login');
  lookups.shift()({userId:'synthetic',draftCycle:'a'.repeat(32)});
  await settle();
  assert.equal(node('guest-nav').querySelector('a').href,'/#home');
  assert.equal(node('guest-nav-label').textContent,'回到解题台');
  for (const link of links) {
    assert.equal(link.href,'/#home');
    assert.equal(link.firstChild.textContent,'回到解题台');
  }
});

test('offline guest setup distinguishes a local installation from a hosted notebook', async t => {
  const {node, lookups, window} = await entry(t);
  lookups.shift()({...guest, offline:true, localSetup:true});
  await settle();
  assert.equal(node('model-note').hidden, false);
  assert.equal(node('model-setup').hidden, false);
  assert.equal(node('account-setup').hidden, false);
  assert.equal(node('landing').querySelectorAll('.landing-start')[0].firstChild.textContent, '进入题本');
  window.dispatchEvent(new Event('shiti-check-session'));
  lookups.shift()({...guest, offline:true});
  await settle();
  assert.equal(node('model-note').hidden, false);
  assert.equal(node('model-setup').hidden, true);
  assert.equal(node('account-setup').hidden, true);
  window.dispatchEvent(new Event('shiti-check-session'));
  lookups.shift()(guest);
  await settle();
  assert.equal(node('model-note').hidden, true);
  assert.equal(node('landing').querySelectorAll('.landing-start')[0].firstChild.textContent, '登录后提问');
});

test('a signed-in visitor can read the offline instructions without losing the return link', async t => {
  const {node, lookups} = await entry(t, {search:'?about'});
  lookups.shift()({userId:'synthetic', draftCycle:'c'.repeat(32), offline:true});
  await settle();
  assert.equal(node('model-note').hidden, false);
  assert.equal(node('model-setup').hidden, true);
  assert.equal(node('landing').querySelectorAll('.landing-start')[0].firstChild.textContent, '回到解题台');
});

test('a disposable Worker notebook warns about data loss even when a model is enabled', async t => {
  const {node, lookups, window} = await entry(t, {search:'?about'});
  const session = {userId:'demo', draftCycle:'e'.repeat(32), temporaryPreview:true};
  lookups.shift()(session);
  await settle();
  assert.equal(node('preview-note').hidden, false);
  assert.equal(node('model-note').hidden, true);
  window.dispatchEvent(new Event('shiti-check-session'));
  lookups.shift()({...session, temporaryPreview:undefined, offline:true});
  await settle();
  assert.equal(node('preview-note').hidden, true);
  assert.equal(node('model-note').hidden, false);
});

test('voice controls require explicit access on a signed-in, online session', async t => {
  const {lookups, window} = await entry(t, {search:'?about'});
  const student = {userId:'synthetic', draftCycle:'c'.repeat(32)};
  const visible = () => document.body.classList.contains('voice-enabled');
  assert.equal(visible(), false);
  lookups.shift()({...guest, voiceEnabled:true});
  await settle();
  assert.equal(visible(), false);
  for (const [settings, enabled] of [[{},false], [{voiceEnabled:true},true],
      [{voiceEnabled:true, offline:true},false], [{voiceEnabled:false},false], [{voiceEnabled:'yes'},false]]) {
    window.dispatchEvent(new Event('shiti-check-session'));
    lookups.shift()({...student, ...settings});
    await settle();
    assert.equal(visible(), enabled);
  }
});
