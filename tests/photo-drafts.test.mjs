import assert from 'node:assert/strict';
import test from 'node:test';
import {openPhotoDraft, retirePhotoDraft} from '../web/photo-drafts.js';

test('image order, pending submission and draft retirement follow the confirmed login', async () => {
  const data = new Map();
  globalThis.sessionStorage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key)
  };
  const a = openPhotoDraft('student-a','first',() => true);
  const ordered = [{id:'second', staged:true}, {id:'first'}];
  a.order(ordered);
  const submission = a.submission('原题', ordered);
  const reopened = openPhotoDraft('student-a','first',() => true);
  assert.deepEqual(reopened.initial, [{id:'second',staged:true}, {id:'first',staged:false}]);
  assert.equal(reopened.submission('原题',ordered), submission);
  assert.notEqual(reopened.submission('改过的题',ordered), submission);
  assert.deepEqual(openPhotoDraft('student-b','first',() => true).initial, []);
  assert.deepEqual(openPhotoDraft('student-a','new',() => true).initial, []);
  const batch = openPhotoDraft('student-a','first',() => true,{key:'exam',limit:12});
  const pages = Array.from({length:12}, (_, page) => ({id:'page-'+page,staged:true}));
  batch.order(pages);
  const request = batch.submission('月考',pages);
  const saved = openPhotoDraft('student-a','first',() => true,{key:'exam',limit:12});
  assert.deepEqual(saved.initial,pages);
  assert.equal(saved.submission('月考',pages),request);
  assert.deepEqual(openPhotoDraft('student-a','first',() => true,{key:'homework',limit:12}).initial,[]);
  assert.deepEqual(openPhotoDraft('student-a','next',() => true,{key:'exam',limit:12}).initial,[]);
  await retirePhotoDraft('student-a','old');
  assert.equal(openPhotoDraft('student-a','first',() => true).initial.length, 2);
  await retirePhotoDraft('student-a','first');
  assert.deepEqual(openPhotoDraft('student-a','first',() => true).initial, []);
});

test('an edited draft restores both images for its login and drops the backup on replacement', async t => {
  const records = new Map(), metadata = new Map();
  const store = {
    put(row) {
      const key = [row.owner, row.cycle, row.id];
      records.set(JSON.stringify(key), row);
      return {result:key};
    },
    get(key) { return {result:records.get(JSON.stringify(key))}; },
    delete(key) { records.delete(JSON.stringify(key)); }
  };
  const db = {transaction() {
    const tx = {objectStore:() => store};
    queueMicrotask(() => tx.oncomplete());
    return tx;
  }};
  globalThis.indexedDB = {open() {
    const request = {result:db};
    queueMicrotask(() => request.onsuccess());
    return request;
  }};
  globalThis.sessionStorage = {
    getItem:key => metadata.get(key) ?? null,
    setItem:(key,value) => metadata.set(key,value),
    removeItem:key => metadata.delete(key)
  };
  t.after(() => { delete globalThis.indexedDB; delete globalThis.sessionStorage; });

  const open = (owner='a',cycle='first') => openPhotoDraft(owner,cycle,() => true);
  const draft = open(), id = 'page', original = new Blob(['full'],{type:'image/jpeg'});
  const edited = new Blob(['cropped'],{type:'image/jpeg'});
  draft.order([{id}]);
  assert.equal(await draft.write(id,edited,true,original),true);
  const row = await open().read(id);
  assert.equal(await new Blob([row.bytes]).text(),'cropped');
  assert.equal(await new Blob([row.originalBytes]).text(),'full');
  assert.equal(row.originalType,'image/jpeg');
  assert.equal(await open('b').read(id),undefined);
  assert.equal(await open('a','second').read(id),undefined);

  // A replacement can supersede an edit while its original is being copied.
  let release, started;
  const copying = new Promise(resolve => { started = resolve; });
  const pending = draft.write(id,edited,true,{type:'image/jpeg',arrayBuffer() {
    started();
    return new Promise(resolve => { release = resolve; });
  }});
  await copying;
  const replacement = draft.write(id,original,true,original);
  release(await original.arrayBuffer());
  assert.equal(await pending,false);
  assert.equal(await replacement,true);
  const restored = await open().read(id);
  assert.equal(await new Blob([restored.bytes]).text(),'full');
  assert.equal('originalBytes' in restored,false);
  await draft.remove([id]);
  assert.equal(await open().read(id),undefined);
});
