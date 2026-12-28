import assert from 'node:assert/strict';
import test from 'node:test';
import {preparePictureBatch, putPicture, setPictureUser} from '../web/pictures.js';

test('upload rejoins the same picture on a lost receipt and stops on a new login', async t => {
  const seen = [];
  const retries = [];
  const id = 'test-picture', url = 'data:image/jpeg;base64,/9j/2Q==';
  setPictureUser('a');
  t.after(() => setPictureUser(null));
  const request = t.mock.method(globalThis, 'fetch', async (path, opts) => {
    seen.push([path,opts.headers['X-Notebook-User'],opts.body]);
    retries.push(opts.headers['X-Huihui-Upload-Retried']);
    if (seen.length === 1) throw new TypeError('lost response');
    return Response.json({ok:true});
  });
  await putPicture(id,url);
  assert.equal(seen.length,2);
  assert.deepEqual(seen[0],seen[1]);
  assert.deepEqual(retries,[undefined,'1']);
  request.mock.mockImplementation(async () => {
    setPictureUser(null);
    setPictureUser('a');
    return Response.json({}, {status:503});
  });
  await assert.rejects(putPicture(id,url), /账号已切换/);
  assert.equal(request.mock.callCount(),3);
});

test('a batch can own upload backoff and reuse its original picture after throttling', async t => {
  setPictureUser('student');
  t.after(() => setPictureUser(null));
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    sent.push({path,options});
    return sent.length === 1
      ? Response.json({}, {status:429,headers:{'Retry-After':'7'}})
      : Response.json({ok:true});
  });
  const url = 'data:image/jpeg;base64,/9j/2Q==';
  await assert.rejects(putPicture('page-id',url,{retry:false}), error =>
    error.status === 429 && error.retryable && error.retryAfterMs === 7000);
  assert.equal(sent.length,1);
  await putPicture('page-id',url,{retry:false,retried:true});
  assert.equal(sent.length,2);
  assert.equal(sent[0].path,sent[1].path);
  assert.equal(sent[0].options.body,sent[1].options.body);
  assert.equal(sent[1].options.headers['X-Huihui-Upload-Retried'],'1');
});

test('one bad file leaves valid selections on both sides in order and identifies its position', async () => {
  const selected = ['first', 'bad', 'third', 'bad'];
  const result = await preparePictureBatch(selected, () => true, async file => {
    if (file === 'bad') throw new Error('无法读取。');
    return {id:file};
  });
  assert.deepEqual(result.photos, [{id:'first'}, {id:'third'}]);
  assert.deepEqual(result.failures, ['本次选择的第 2 张未添加：无法读取。', '本次选择的第 4 张未添加：无法读取。']);
});

test('switching accounts discards the partially prepared batch', async () => {
  let active = true;
  const prepared = [];
  const result = await preparePictureBatch(['first','second'], () => active, async file => {
    prepared.push(file); active = false;
    return {id:file};
  });
  assert.equal(result,null);
  assert.deepEqual(prepared,['first']);
});
