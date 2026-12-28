import test from "node:test";
import assert from "node:assert/strict";
import {openRecordSaves} from "../web/record-saves.js";
import {clearTabUser, confirmTabUser, hasPendingRecordEdits} from "../web/session-data.js";

function storage() {
  const values = new Map();
  return {
    get length() { return values.size; }, key:i => [...values.keys()][i],
    getItem:k => values.get(k) ?? null, setItem:(k,v) => values.set(k,v), removeItem:k => values.delete(k)
  };
}

test("refresh replays just the latest changes, preserving newer remote answers and mastery", () => {
  globalThis.sessionStorage = storage();
  globalThis.localStorage = storage();
  confirmTabUser("student", "cycle");
  const edit = openRecordSaves("student");
  const turn = {id:"follow", message:"followup", recentRequestedAt:4};
  const item = {id:"record", question:"never copied to tab", known:true, knownUpdated:3, events:[turn]};
  edit.remember(item);
  item.known = false;
  item.knownUpdated++;
  edit.remember(item);
  edit.remember(item, turn);
  const key = sessionStorage.key(sessionStorage.length - 1);
  assert.ok(!sessionStorage.getItem(key).includes(item.question));
  assert.ok(hasPendingRecordEdits());
  const reloaded = openRecordSaves("student");
  assert.equal(reloaded.saveId(item.id), edit.saveId(item.id));
  const fresh = {id:item.id, known:true, knownUpdated:1, events:[]};
  assert.equal(reloaded.apply(fresh), true);
  assert.equal(reloaded.apply(fresh), false);
  assert.equal(fresh.known, false);
  assert.deepEqual(fresh.events, [turn]);
  fresh.knownUpdated = 10; fresh.known = true;
  fresh.events[0].reply = {answer:"new server answer"};
  assert.equal(reloaded.apply(fresh), false);
  assert.ok(fresh.known);
  assert.equal(fresh.events[0].reply.answer, "new server answer");
  reloaded.forget(item.id);
  assert.deepEqual(openRecordSaves("student").ids(), []);
  assert.ok(!hasPendingRecordEdits());
  edit.remember(item);
  confirmTabUser("other", "other-cycle");
  assert.deepEqual(openRecordSaves("student").ids(), []);
  assert.equal(edit.remember(item), false);
  confirmTabUser("student", "new-cycle");
  assert.deepEqual(openRecordSaves("student").ids(), []);
  assert.equal(edit.remember(item), false);
  openRecordSaves("student").remember(item);
  clearTabUser("student");
  assert.equal(hasPendingRecordEdits(), false);
});

test("a newer retry survives reload, and an older request cannot overwrite a terminal failure", () => {
  globalThis.sessionStorage = storage();
  globalThis.localStorage = storage();
  confirmTabUser("student", "cycle");
  const journal = openRecordSaves("student");
  const record = {id:"r",events:[{id:"turn",recentRequestedAt:6,error:"server error"}]};
  journal.remember(record, {id:"turn",recentRequestedAt:6,error:""});
  assert.equal(journal.apply(record), false);
  journal.remember(record, {id:"turn",recentRequestedAt:7,error:""});
  assert.equal(journal.apply(record), true);
  assert.equal(record.events[0].error,"");
  assert.equal(record.events.length,1);
});
