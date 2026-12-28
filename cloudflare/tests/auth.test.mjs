import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {test} from "node:test";
import {Auth, getAvatar, readProfile, saveProfile, verifyJpeg} from "../src/auth.js";
import {NotebookStore} from "../src/notebook.js";
import {makeSqlStorage} from "./sql-storage.mjs";

const exampleSalt = Buffer.from([...Array(16).keys()]);
// Cross-runtime fixtures produced by Python hashlib.pbkdf2_hmac("sha256", ..., salt, 600000).
const digestA = Buffer.from("b305e443f6f34e30ea8de76e1427abb5b71b0f1392fee479ee3da841d7b55c45", "hex");
const digestB = Buffer.from("1c5efaf209a6b970e5967c17803ed08ff67f4ba1f78b21ff85865e4628acd4a5", "hex");
const status = code => error => error.status === code;
const profile = {displayName:"练习生", stage:"高中", bio:"第一行\n第二行", version:0};

function fixture(t) {
  const storage = makeSqlStorage();
  t.after(() => storage.close());
  new NotebookStore(storage);
  const auth = new Auth(storage);
  for (const [id, username, lookup, digest] of [["one", "Alpha", "alpha", digestA], ["two", "Straße", "strasse", digestB]]) {
    storage.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,?,?)", id, username, lookup, exampleSalt, digest);
  }
  return {auth, storage};
}

test("the imported session, draft label and original salted password survive account switching", async t => {
  const {auth, storage} = fixture(t);
  const oldToken = "a".repeat(43);
  storage.sql.exec("INSERT INTO sessions VALUES(?,?,?)", createHash("sha256").update(oldToken).digest(), "one", Math.floor(Date.now()/1000)+60);
  assert.deepEqual(await auth.session(oldToken), {userId:"one", username:"Alpha", configured:true,
    profile:{displayName:"", stage:"", bio:"", hasAvatar:false, version:0}, draftCycle:"b9e40b9bceaefa08c8665b818ae551ea"});
  await assert.rejects(auth.login("alpha", "wrong", "192.0.2.1", oldToken), status(401));
  assert.equal((await auth.session(oldToken)).userId, "one");
  const first = await auth.login(" ＡＬＰＨＡ ", "9", "192.0.2.1", oldToken);
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.session.userId, "one");
  assert.equal((await auth.session(oldToken)).userId, null);
  const next = await auth.login("STRAẞE", "𝕒 小组", "2001:db8:1::a", first.token);
  assert.equal(next.session.userId, "two");
  assert.equal((await auth.session(first.token)).userId, null);
  assert.notEqual(next.session.draftCycle, first.session.draftCycle);
  assert.equal(storage.sql.exec("SELECT count(*) AS n FROM sessions").one().n, 1);
  await auth.logout(next.token);
  assert.deepEqual(await auth.session(next.token), {userId:null, username:null, configured:true});
});

test("disabled and expired accounts cannot authenticate or continue an existing session", async t => {
  const {auth, storage} = fixture(t);
  const {token} = await auth.login("Alpha", "9", "::ffff:192.0.2.13", null);
  storage.sql.exec("UPDATE sessions SET expires=0");
  assert.equal((await auth.session(token)).userId, null);
  storage.sql.exec("UPDATE sessions SET expires=20000000000");
  storage.sql.exec("UPDATE accounts SET enabled=0");
  assert.deepEqual(await auth.session(token), {userId:null, username:null, configured:false});
  await assert.rejects(auth.login("alpha", "9", "192.0.2.13", null), status(401));
  await assert.rejects(auth.login("missing", "9", "192.0.2.13", null), status(401));
});

test("rate limits survive an Auth restart, keep failures after success, and share IPv6 /64s", async t => {
  const {auth, storage} = fixture(t);
  for (let i=0; i<4; i++) await assert.rejects(auth.login("Ａlpha", null, "192.0.2.1", null), status(401));
  await auth.login("alpha", "9", "192.0.2.2", null);
  await assert.rejects(auth.login("ALPHA", null, "192.0.2.3", null), status(401));
  const restarted = new Auth(storage);
  await assert.rejects(restarted.login("alpha", "9", "192.0.2.4", null), status(429));
  for (let i=0; i<24; i++) await assert.rejects(auth.login("acct"+i, null, "2001:db8:2::"+(i+1).toString(16), null), status(401));
  await assert.rejects(auth.login("another", null, "2001:db8:2::ee", null), status(429));
  await assert.rejects(auth.login("another", null, "2001:db8:3::ee", null), status(401));
  await assert.rejects(auth.login("another", null, "not-an-ip", null), status(403));
  for (let i=0; i<24; i++) await assert.rejects(auth.login("mapped"+i, null, "::ffff:198.51.100.4", null), status(401));
  await assert.rejects(auth.login("mapped-extra", null, "198.51.100.4", null), status(429));
  assert.equal(storage.sql.exec("SELECT count(*) AS n FROM login_attempts WHERE typeof(source)='blob' AND length(source)=32 AND length(account)=32").one().n, 54);
});

// A solid grayscale or 4:4:4 RGB baseline JPEG. Every block encodes DC=0 and AC EOB.
function syntheticJpeg(width, height, count=1) {
  const segment = (id, payload) => Buffer.from([255, id, (payload.length+2)>>>8, (payload.length+2)&255, ...payload]);
  const components = Array.from({length:count}, (_, i) => i+1);
  const scanHeader = segment(218, [count, ...components.flatMap(id=>[id, 0]), 0, 63, 0]);
  const frame = segment(192, [8, height>>>8, height&255, width>>>8, width&255, count, ...components.flatMap(id=>[id, 17, 0])]);
  const table = [1, ...Array(15).fill(0), 0];
  const bits = Math.ceil(width/8)*Math.ceil(height/8)*count*2;
  const scan = Buffer.alloc(Math.ceil(bits/8));
  if (bits % 8) scan[scan.length-1] = (1 << (8 - bits%8)) - 1;
  return Buffer.concat([Buffer.from([255,216]), segment(219,[0,...Array(64).fill(1)]), frame,
    segment(196,[0,...table,16,...table]), scanHeader, scan, Buffer.from([255,217])]);
}

const uri = jpeg => "data:image/jpeg;base64," + jpeg.toString("base64");

test("JPEGs receive full strict decode including entropy, size limits and large unsampled images", async () => {
  const grey = syntheticJpeg(64, 64);
  const large = syntheticJpeg(3264, 2448, 3);
  assert.deepEqual(Buffer.from(await verifyJpeg(uri(large))), large);
  for (let i=1; i<=8; i++) {
    const jpeg = syntheticJpeg(15*i, 21+i);
    assert.deepEqual(Buffer.from(await verifyJpeg(uri(jpeg))), jpeg);
  }
  await assert.rejects(verifyJpeg(uri(Buffer.concat([grey.subarray(0,-10), grey.subarray(-2)]))), status(400));
  await assert.rejects(verifyJpeg(uri(grey.subarray(0,-2))), status(400));
  await assert.rejects(verifyJpeg(uri(Buffer.concat([grey, grey]))), status(400));
  await assert.rejects(verifyJpeg("data:image/jpeg;base64,"+"?".repeat(24)), status(400));
  await assert.rejects(verifyJpeg(uri(syntheticJpeg(300, 1)), {maxEdge:256}), status(413));
  await assert.rejects(verifyJpeg(uri(syntheticJpeg(4000, 2001))), status(413));
  await assert.rejects(verifyJpeg("data:image/jpeg;base64,"+"A".repeat(1500000)), status(413));
  assert.deepEqual(Buffer.from(await verifyJpeg(uri(grey))), grey);
});

test("profile validation, image removal and concurrent versions remain isolated by owner", async t => {
  const {storage} = fixture(t);
  const jpeg = syntheticJpeg(48, 48);
  const first = await saveProfile(storage, "one", {...profile, avatar:uri(jpeg)});
  assert.deepEqual(first, {...profile, version:1, hasAvatar:true});
  assert.deepEqual(Buffer.from(getAvatar(storage, "one")), jpeg);
  assert.equal(getAvatar(storage, "two"), null);
  assert.equal(readProfile(storage, "two").displayName, "");
  const race = await Promise.allSettled([
    saveProfile(storage, "one", {...profile, version:1, avatar:uri(jpeg)}),
    saveProfile(storage, "one", {...profile, version:1, displayName:"新名"})
  ]);
  assert.equal(race.filter(x=>x.status==="fulfilled").length, 1);
  assert.equal(race.find(x=>x.status==="rejected").reason.status, 409);
  await assert.rejects(saveProfile(storage, "one", {...profile, version:2, avatar:uri(jpeg)}, () => {
    throw Object.assign(new Error("frozen"), {status:503});
  }), status(503));
  assert.equal(readProfile(storage, "one").version, 2);
  await assert.rejects(saveProfile(storage, "one", {...profile, version:2, role:"owner"}), status(400));
  await assert.rejects(saveProfile(storage, "one", {...profile, version:2, avatar:uri(syntheticJpeg(257,10))}), status(413));
  await assert.rejects(saveProfile(storage, "one", {...profile, version:2, displayName:"a\u0000b"}), status(400));
  assert.equal((await saveProfile(storage, "one", {...profile, version:2, avatar:null})).hasAvatar, false);
  assert.equal(getAvatar(storage, "one"), null);
});

test("device list and remote sign-out are scoped to each active login owner", async t => {
  const {auth,storage} = fixture(t);
  const iphone = await auth.login("Alpha","9","192.0.2.4",null,"iPhone Version/18 Safari/");
  const mac = await auth.login("Alpha","9","192.0.2.5",null,"Macintosh Chrome/ Safari/");
  const other = await auth.login("STRASSE","𝕒 小组","192.0.2.6",null,"Windows Edg/ Chrome/");
  const list = auth.devices("one", mac.token);
  assert.deepEqual(new Set(list.map(row => row.label)), new Set(["Chrome · Mac","Safari · iPhone"]));
  const here = list.find(row => row.current), remote = list.find(row => !row.current);
  assert.equal(here.label,"Chrome · Mac");
  assert.throws(()=>auth.devices("one", other.token, remote.id), status(401));
  assert.throws(()=>auth.devices("one", mac.token, here.id), status(409));
  auth.devices("two",other.token,remote.id);
  assert.ok(auth.currentUser(iphone.token));
  auth.devices("one",mac.token,remote.id);
  auth.devices("one",mac.token,remote.id);
  assert.equal(auth.currentUser(iphone.token),undefined);
  assert.equal(auth.devices("one",mac.token).length,1);
  assert.equal(auth.devices("two",other.token).length,1);
  storage.sql.exec("DELETE FROM session_devices");
  assert.equal(auth.devices("one",mac.token)[0].label,"设备信息未知");
});
