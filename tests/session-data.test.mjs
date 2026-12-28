import assert from 'node:assert/strict';
import test from 'node:test';

function tabStorage() {
  const entries = new Map();
  return {
    get length() { return entries.size; },
    key(i) { return [...entries.keys()][i]; },
    getItem(k) { return entries.get(k) ?? null; },
    setItem(k, v) { entries.set(k, v); },
    removeItem(k) { entries.delete(k); }
  };
}

test('logout clears only that student’s question, replies and view in this tab', async () => {
  globalThis.sessionStorage = tabStorage();
  globalThis.localStorage = tabStorage();
  const {clearTabUser, confirmTabUser, tabHasUser} = await import('../web/session-data.js?logout');
  confirmTabUser('student-a', 'first-cycle');
  const owned = ['shiti.question.draft.student-a', 'shiti.view.student-a',
    'shiti.draft.student-a.question', 'shiti.draft.student-a.follow-practice', 'shiti.draft.student-a.practice'];
  const other = ['shiti.question.draft.student-ab', 'shiti.view.student-ab', 'shiti.draft.student-ab.question',
    'shiti.view.student-a-extra', 'unrelated'];
  for (const key of [...owned, ...other]) sessionStorage.setItem(key, 'sample');
  clearTabUser('student-ab');
  assert.ok(tabHasUser('student-a'));
  assert.equal(sessionStorage.getItem(owned[0]), 'sample');
  for (const key of other) sessionStorage.setItem(key, 'sample');
  clearTabUser('student-a');
  assert.equal(tabHasUser('student-a'), false);
  assert.equal(sessionStorage.getItem('shiti.tab.owner'), null);
  for (const key of owned) assert.equal(sessionStorage.getItem(key), null);
  for (const key of other) assert.equal(sessionStorage.getItem(key), 'sample');
});

test('refresh retains unsent work, confirmed expiry or account switch clears only the previous owner', async () => {
  for (const next of [null, 'student-b']) {
    globalThis.sessionStorage = tabStorage();
    globalThis.localStorage = tabStorage();
    const opened = await import('../web/session-data.js?opened=' + next);
    opened.confirmTabUser('student-a', 'first-cycle');
    sessionStorage.setItem('shiti.question.draft.student-a', 'retained across a refresh');
    sessionStorage.setItem('shiti.question.draft.student-b', 'another account');
    const refreshed = await import('../web/session-data.js?refreshed=' + next);
    refreshed.confirmTabUser('student-a', 'first-cycle');
    assert.equal(sessionStorage.getItem('shiti.question.draft.student-a'), 'retained across a refresh');
    const newDocument = await import('../web/session-data.js?new=' + next);
    newDocument.confirmTabUser(next, next ? 'other-cycle' : undefined);
    assert.equal(sessionStorage.getItem('shiti.question.draft.student-a'), null);
    assert.equal(sessionStorage.getItem('shiti.question.draft.student-b'), 'another account');
  }
});

test('a tab which missed logout discards old drafts before reopening the same account', async () => {
  globalThis.sessionStorage = tabStorage();
  globalThis.localStorage = tabStorage();
  const first = await import('../web/session-data.js?inactive-first');
  first.confirmTabUser('student-a', 'first-cycle');
  const keys = ['shiti.question.draft.student-a', 'shiti.view.student-a', 'shiti.draft.student-a.reply'];
  for (const k of keys) sessionStorage.setItem(k, 'former login');
  sessionStorage.setItem('shiti.question.draft.student-b','retained');
  // No logout notice is delivered to this tab. Even a different tab or client
  // that never recorded a local boundary cannot cause it to adopt the old data.
  const reopened = await import('../web/session-data.js?inactive-last');
  reopened.confirmTabUser('student-a', 'second-cycle');
  for (const k of keys) assert.equal(sessionStorage.getItem(k), null);
  assert.equal(sessionStorage.getItem('shiti.question.draft.student-b'), 'retained');
  sessionStorage.setItem(keys[0], 'new login');
  reopened.clearTabUser('student-a', 'first-cycle');
  assert.equal(sessionStorage.getItem(keys[0]), 'new login');
  assert.ok(reopened.tabHasUser('student-a'));
});

test('unlabelled pre-upgrade drafts can be adopted until that account crosses a known login boundary', async () => {
  for (const ended of [false, true]) {
    globalThis.sessionStorage = tabStorage();
    globalThis.localStorage = tabStorage();
    const tab = await import('../web/session-data.js?legacy=' + ended);
    sessionStorage.setItem('shiti.question.draft.student-a', 'older draft');
    sessionStorage.setItem('shiti.question.draft.student-b', 'another student');
    tab.markLoginBoundary(ended ? 'student-a' : 'student-b');
    tab.confirmTabUser('student-a', 'first-seen-cycle');
    assert.equal(sessionStorage.getItem('shiti.question.draft.student-a'), ended ? null : 'older draft');
    assert.equal(sessionStorage.getItem('shiti.question.draft.student-b'), 'another student');
  }
});

test('logout requires the application acknowledgement before removing any draft', async () => {
  const {logoutConfirmed} = await import('../web/session-data.js');
  const receipt = (body, type, status = 200) => new Response(body, {status, headers:{'Content-Type':type}});
  assert.ok(await logoutConfirmed(receipt('{"ok":true}', 'application/json; charset=utf-8')));
  for (const reply of [receipt('<title>Maintenance</title>', 'text/html'), receipt('', 'application/json'),
      receipt('{}', 'application/json'), receipt('{"ok":false}', 'application/json'),
      receipt('{"ok":true}', 'application/json', 503)]) {
    assert.equal(await logoutConfirmed(reply), false);
  }
});
