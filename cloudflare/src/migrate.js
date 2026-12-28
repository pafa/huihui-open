import {Buffer} from "node:buffer";
import {createHash, createHmac, timingSafeEqual} from "node:crypto";
import {notebookSchema, notebookSchemaId} from "./schema.js";
import {administrate} from "./administration.js";

// The Mac stores this rate-limit table in its own HHLL SQLite file.
export const transferTables = [...notebookSchema.tables, {
  name:"login_attempts", columns:["id","account","source","stamp"], types:["blob","blob","blob","integer"], pk:["id"],
}];
const byName = new Map(transferTables.map(t => [t.name,t]));
const MAX_BODY = 16 * 1024 * 1024;
const PAGE_BYTES = 1536 * 1024;
const PART_BYTES = 512 * 1024;
const MAX_ROWS = 64;
const DATE = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0,10);
const hex = /^[0-9a-f]{64}$/;
const transferId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const response = (value,status=200) => Response.json(value,{status,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
function reject(status, message) { throw Object.assign(new Error(message), {status,transferError:true}); }
function check(value,status,message) { if (!value) reject(status,message); }
function readMeta(store,key) { return store.one("SELECT value FROM huihui_store_meta WHERE name=?",key)?.value ?? null; }
function meta(store,key,value) {
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",key,value);
}
function current(store) {
  const state=readMeta(store,"transfer");
  return state ? JSON.parse(state) : null;
}
function save(store,state) { meta(store,"transfer",JSON.stringify(state)); }
function clear(store,state) {
  store.sql.exec("DELETE FROM huihui_store_meta WHERE name='transfer' OR name GLOB ?", "receipt:"+state.id+":*");
  if(store.one("SELECT 1 FROM sqlite_master WHERE name='huihui_transfer_parts'"))
    store.sql.exec("DELETE FROM huihui_transfer_parts WHERE id=?",state.id);
}
export function migrationFrozen(store) {
  return !!readMeta(store,"transfer") || !readMeta(store,"activatedDate");
}
export function assertWritable(store) {
  if (migrationFrozen(store)) throw Object.assign(new Error("系统正在维护，请稍后重试。"), {status:503});
}

function counts(store) {
  return Object.fromEntries(transferTables.map(t => [t.name,store.one("SELECT COUNT(*) AS n FROM "+t.name).n]));
}
function queued(store, states) {
  if (!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_jobs'")) return false;
  return !!store.one("SELECT 1 FROM learning_jobs WHERE state IN ("+states.map(()=>"?").join()+") LIMIT 1",...states);
}
function drained(store,hasActive) {
  check(!hasActive() && !queued(store,["queued","running"]),409,"仍有正在落库的学习请求。");
}
function getTable(name) {
  const table=byName.get(name);
  check(table,400,"未知的数据表。");
  return table;
}
function typed(value,type) {
  if (value === null) return null;
  check(typeof value==="string",400,"迁移值类型有误。");
  if (type==="blob") {
    const binary=Buffer.from(value,"base64");
    check(binary.toString("base64")===value,400,"二进制值格式有误。");
    return binary.buffer.slice(binary.byteOffset,binary.byteOffset+binary.byteLength);
  }
  if (type==="integer") {
    check(/^(?:0|-?[1-9]\d{0,18})$/.test(value) && BigInt(value)>=-(2n**63n) && BigInt(value)<2n**63n,400,"整数越界。");
  }
  return value; // The INTEGER affinity converts exact decimal text, including int64 values outside JS precision.
}
function columnsEqual(left,right) { return transferTables.every(t=>left[t.name]===right[t.name]); }
function rowPage(store,table,start,limit=MAX_ROWS) {
  check(Number.isSafeInteger(start) && start>=0,400,"页码无效。");
  const names=table.columns.map((name,i)=>table.types[i]==="integer" ? "CAST("+name+" AS TEXT)" : name);
  const cursor=store.sql.exec("SELECT "+names.join()+" FROM "+table.name+" ORDER BY "+table.pk.join()+" LIMIT ? OFFSET ?",limit,start);
  const rows=[];
  let bytes=0;
  for(const raw of cursor.raw()) {
    const row=raw.map((v,i)=>v===null || table.types[i]!=="blob" ? v : Buffer.from(v).toString("base64"));
    const body=table.columns.indexOf("body");
    if(body!==-1) row[body]=store.bodies.text(row[0],row[1],row[body]);
    const length=Buffer.byteLength(JSON.stringify(row));
    if (rows.length && bytes+length>PAGE_BYTES) break;
    rows.push(row);
    bytes+=length;
    if(bytes>=PAGE_BYTES) break;
  }
  return rows;
}
function partDescriptor(raw) {
  return {size:raw.length,sha256:createHash("sha256").update(raw).digest("hex")};
}
function assembleParts(store,id,table,start,spec) {
  check(spec && Number.isSafeInteger(spec.size) && spec.size>PAGE_BYTES && hex.test(spec.sha256),400,"分段记录格式有误。");
  let length=0;
  const parts=[];
  for(const row of store.sql.exec("SELECT part,bytes FROM huihui_transfer_parts WHERE id=? AND tbl=? AND start=? ORDER BY part",id,table,start)) {
    check(row.part===parts.length,409,"记录分段不连续。");
    const bytes=Buffer.from(row.bytes);
    parts.push(bytes);
    length+=bytes.length;
  }
  check(length===spec.size && parts.length===Math.ceil(length/PART_BYTES),409,"记录分段未齐。");
  const raw=Buffer.concat(parts);
  check(partDescriptor(raw).sha256===spec.sha256,409,"记录分段校验失败。");
  return JSON.parse(raw.toString("utf8"));
}
function seed(key,id,table) {
  return createHmac("sha256",key).update("huihui-migration/1\n"+notebookSchemaId+"\n"+id+"\n"+table+"\n").digest("hex");
}
function advance(key,prior,row) {
  return createHmac("sha256",key).update(Buffer.from(prior,"hex")).update(JSON.stringify(row)).update("\n").digest("hex");
}
function triggerName(sql) {
  const match=/^CREATE TRIGGER ([a-z_]+)\s/i.exec(sql);
  if (!match) throw Error("unsupported application trigger");
  return match[1];
}
function restoreTriggers(store) {
  for(const ddl of notebookSchema.triggers) {
    const name=triggerName(ddl);
    if (!store.one("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?",name)) store.sql.exec(ddl);
  }
}
function cleanImport(store,state) {
  check(state.mode==="import" && !readMeta(store,"activatedDate"),409,"只能撤销从未开放的首次导入。");
  for(const ddl of notebookSchema.triggers) store.sql.exec("DROP TRIGGER IF EXISTS "+triggerName(ddl));
  for(const table of [...transferTables].reverse()) store.sql.exec("DELETE FROM "+table.name);
  restoreTriggers(store);
  clear(store,state);
}
function envelope(env,request) {
  const now=Math.floor(Date.now()/1000);
  const scope=env.MIGRATION_SCOPE || "";
  check(/^[A-Za-z0-9._-]{1,100}$/.test(scope),404,"未开启维护通道。");
  const credentials=[];
  for (const [role,name,key,until] of [
    ["transfer",scope,env.MIGRATION_KEY,env.MIGRATION_UNTIL],
    ["admin",scope+".admin",env.ADMIN_KEY,env.ADMIN_UNTIL],
  ]) {
    const end=Date.parse(until || "");
    if (!/^[A-Za-z0-9_-]{43}$/.test(key || "") || !(end>Date.now() && end<=Date.now()+86400000)) continue;
    const secret=Buffer.from(key,"base64url");
    if (secret.length===32 && secret.toString("base64url")===key) credentials.push({role,scope:name,key:secret});
  }
  check(credentials.length,404,"未开启维护通道。");
  check(credentials.length<2 || !timingSafeEqual(credentials[0].key,credentials[1].key),404,"维护授权须使用独立密钥。");
  const timestamp=request.headers.get("X-Huihui-Time") || "", nonce=request.headers.get("X-Huihui-Nonce") || "";
  const signed=request.headers.get("X-Huihui-Signature") || "";
  check(/^\d{10}$/.test(timestamp) && Math.abs(now-Number(timestamp))<=120 && /^[a-f0-9]{32}$/.test(nonce) &&
    hex.test(signed),403,"维护签名无效。");
  return {credentials,timestamp,nonce,signed,now};
}
function verifyBody(auth,raw) {
  const digest=createHash("sha256").update(raw).digest("hex");
  const supplied=Buffer.from(auth.signed,"hex");
  for (const credential of auth.credentials) {
    const signedText=["huihui-transfer/1",credential.scope,auth.timestamp,auth.nonce,digest].join("\n");
    const expected=createHmac("sha256",credential.key).update(signedText).digest();
    if (timingSafeEqual(expected,supplied)) return {...credential,nonce:auth.nonce,now:auth.now};
  }
  reject(403,"维护签名无效。");
}

function publications(store) {
  const rows = store.sql.exec("SELECT substr(name,11) AS version,value AS date FROM huihui_store_meta WHERE name GLOB 'published:*' ORDER BY name").toArray();
  const active = readMeta(store, "activeRelease");
  if (active && !rows.some(row => row.version === active)) rows.push({version:active, date:readMeta(store,"activatedDate")});
  return {active, releases:rows.map(row => ({...row, build:readMeta(store, "build:" + row.version)}))};
}

function checkedPublications(ledger) {
  if (ledger == null) return null;  // Older Mac exports have no release ledger.
  check(Array.isArray(ledger.releases) && ledger.releases.length > 0 && ledger.releases.length <= 10000,
    400, "备份的发布日期清单无效。");
  const versions = new Set();
  const releases = ledger.releases.map(row => {
    const validVersion = typeof row?.version === "string" && /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(row.version);
    const timestamp = typeof row?.date === "string" ? Date.parse(row.date + "T00:00:00Z") : NaN;
    check(validVersion && !versions.has(row.version) && Number.isFinite(timestamp) &&
      new Date(timestamp).toISOString().slice(0,10) === row.date && (row.build === null || (typeof row.build === "string" && hex.test(row.build))),
      400, "备份的版本、日期或构建指纹无效。");
    versions.add(row.version);
    return {version:row.version, date:row.date, build:row.build};
  });
  check(versions.has(ledger.active), 400, "备份缺少当时启用的版本。");
  return {active:ledger.active, releases};
}

function activate(store,version,runtime) {
  const key="published:"+version, build="build:"+version;
  const oldVersion=readMeta(store,"activeRelease"), oldDate=readMeta(store,"activatedDate");
  if(oldVersion && oldDate && !readMeta(store,"published:"+oldVersion)) meta(store,"published:"+oldVersion,oldDate);
  const previousDate=readMeta(store,key);
  if(!previousDate) {
    const parts=version.split(".").map(BigInt);
    const versions=store.sql.exec("SELECT substr(name,11) AS version FROM huihui_store_meta WHERE name GLOB 'published:*'");
    for(const row of versions) {
      const previous=row.version.split(".").map(BigInt);
      const difference=parts.findIndex((part,i)=>part!==previous[i]);
      check(difference<0 || parts[difference]>previous[difference],409,"此新版本低于已发布版本。");
    }
  }
  const date=previousDate || DATE();
  meta(store,key,date);
  if(runtime) meta(store,build,runtime);
  meta(store,"activeRelease",version);
  meta(store,"activatedDate",date);
  return {active:true,release:version,activatedDate:date};
}

function execute(store, data, auth, hasActive, version, runtime, instance) {
  const {action,id}=data;
  check(transferId.test(id ?? ""),400,"迁移编号无效。");
  check(data.schema===notebookSchemaId,409,"本地与云端数据库结构不匹配。");
  if (action==="admin" || auth.role==="admin") {
    check(action==="admin" && auth.role==="admin",403,"维护授权范围不符。");
    check(!migrationFrozen(store),409,"账号管理仅在已启用且未冻结的应用上开放。");
    return administrate(store,data);
  }
  if(action==="resume" || action==="activate") {
    check(typeof version==="string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
      data.release===version && (!runtime || hex.test(runtime)),409,"版本与该 Worker 正在执行的候选不一致。");
    const knownBuild=readMeta(store,"build:"+version);
    check(!knownBuild || knownBuild===runtime,409,"此产品版本已经绑定另一份运行包。");
  }
  let state=current(store);
  if (action==="status") return {schema:notebookSchemaId,frozen:migrationFrozen(store),phase:state?.phase ?? null,
    active:!!readMeta(store,"activatedDate"),id:state?.id ?? null,release:readMeta(store,"activeRelease"),
    activatedDate:readMeta(store,"activatedDate"),runtimeVersion:version,runtimeBuild:runtime,
    activeBuild:readMeta(store,"build:"+readMeta(store,"activeRelease")),instance};
  if(action==="activate") {
    check(!state && !migrationFrozen(store),409,"先完成首次导入或当前维护。");
    return activate(store,version,runtime);
  }
  if (!state && (action==="resume" || action==="abort")) {
    const finished=JSON.parse(readMeta(store,"lastTransfer") || "null");
    if (finished?.id===id && finished.action===action) return finished.result;
  }
  if (action==="begin" || action==="freeze") {
    const mode=action==="begin" ? "import" : "export";
    if (state) {
      check(state.id===id && state.mode===mode,409,"已有另一项维护操作。");
      if (mode==="import") check(columnsEqual(state.expected,data.counts??{}) && columnsEqual(state.proofs,data.proofs??{}) &&
        JSON.stringify(state.publications ?? null) === JSON.stringify(checkedPublications(data.publications)),
        409,"该编号已经绑定另一份快照。");
      return {phase:state.phase,offsets:state.offsets ?? {}};
    }
    if (mode==="export") {
      check(readMeta(store,"activatedDate"),409,"此库尚未激活。");
      check(!queued(store,["queued"]),409,"已有已受理但尚未开始的学习请求，请稍后重试。");
      state={id,mode,phase:"frozen"};
    } else {
      drained(store,hasActive);
      const existing=counts(store);
      check(!readMeta(store,"activatedDate") && Object.values(existing).every(n=>n===0),409,"导入需要全新的空目标。");
      check(data.counts?.accounts>0 && transferTables.every(t=>Number.isSafeInteger(data.counts[t.name]) &&
        data.counts[t.name]>=0 && hex.test(data.proofs?.[t.name] || "")),400,"迁移清单无效。");
      state={id,mode,phase:"copy",expected:data.counts,proofs:data.proofs,offsets:existing,checks:{},publications:checkedPublications(data.publications)};
      for(const ddl of notebookSchema.triggers) store.sql.exec("DROP TRIGGER "+triggerName(ddl));
    }
    save(store,state);
    return {phase:state.phase,offsets:state.offsets ?? {}};
  }
  check(state?.id===id,409,"指定的维护操作尚未开始。");
  if (action==="abort") {
    cleanImport(store,state);
    const result={aborted:true};
    meta(store,"lastTransfer",JSON.stringify({id,action,result}));
    return result;
  }
  if (action==="batch") {
    const table=getTable(data.table), rows=data.rows, offset=data.start;
    check(state.mode==="import" && state.phase==="copy",409,"当前不接受数据写入。");
    check(Array.isArray(rows) && rows.length>0 && rows.length<=MAX_ROWS &&
      Number.isSafeInteger(offset) && offset>=0,400,"数据批次无效。");
    const hash=createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    const receipt="receipt:"+id+":"+table.name+":"+offset;
    if(offset<state.offsets[table.name]) {
      check(readMeta(store,receipt)===hash,409,"重试的批次与之前不同。");
      return {next:offset+rows.length};
    }
    const index=transferTables.indexOf(table);
    check(transferTables.slice(0,index).every(t=>state.offsets[t.name]===state.expected[t.name]) &&
      offset===state.offsets[table.name] && offset+rows.length<=state.expected[table.name],409,"批次顺序或数量不符。");
    const sql="INSERT INTO "+table.name+" ("+table.columns.join()+") VALUES ("+table.columns.map(()=>"?").join()+")";
    for(const [i,wire] of rows.entries()) {
      const row=Array.isArray(wire) ? wire : assembleParts(store,id,table.name,offset+i,wire);
      check(Array.isArray(row) && row.length===table.columns.length,400,"数据列数不符。");
      const values=row.map((v,i)=>typed(v,table.types[i]));
      const body=table.columns.indexOf("body");
      if(body!==-1) values[body]=store.bodies.stored(values[0],values[1],values[body]);
      store.sql.exec(sql,...values);
      if(!Array.isArray(wire)) store.sql.exec("DELETE FROM huihui_transfer_parts WHERE id=? AND tbl=? AND start=?",id,table.name,offset+i);
    }
    state.offsets[table.name]+=rows.length;
    meta(store,receipt,hash);
    save(store,state);
    return {next:state.offsets[table.name]};
  }
  if(action==="fragment") {
    const table=getTable(data.table), start=data.start, part=data.part;
    check(state.mode==="import" && state.phase==="copy" && start===state.offsets[table.name] && start<state.expected[table.name] &&
      Number.isSafeInteger(part) && part>=0 && typeof data.bytes==="string" && data.bytes.length<=Math.ceil(PART_BYTES/3)*4,
      409,"分段位置无效。");
    const binary=typed(data.bytes,"blob");
    check(binary.byteLength>0 && binary.byteLength<=PART_BYTES,400,"记录分段大小无效。");
    store.sql.exec("CREATE TABLE IF NOT EXISTS huihui_transfer_parts(id TEXT,tbl TEXT,start INTEGER,part INTEGER,bytes BLOB NOT NULL,PRIMARY KEY(id,tbl,start,part))");
    const old=store.one("SELECT bytes=? AS equal FROM huihui_transfer_parts WHERE id=? AND tbl=? AND start=? AND part=?",binary,id,table.name,start,part);
    if(old) check(old.equal,409,"重试分段与原数据不符。");
    else store.sql.exec("INSERT INTO huihui_transfer_parts VALUES(?,?,?,?,?)",id,table.name,start,part,binary);
    return {part};
  }
  if (action==="seal") {
    check(state.mode==="import",409,"只有导入可以提交。");
    if(state.phase==="copy") {
      check(columnsEqual(counts(store),state.expected),409,"各表实际数量与迁移清单不同。");
      check(!store.one("PRAGMA foreign_key_check"),409,"迁移数据外键检查失败。");
      restoreTriggers(store);
      state.phase="verify";
      save(store,state);
    }
    return {phase:state.phase};
  }
  if (action==="verify") {
    check(state.mode==="import" && ["verify","verified"].includes(state.phase),409,"当前不可核验。");
    const table=getTable(data.table);
    const previous=state.checks[table.name] ?? {n:0,digest:seed(auth.key,id,table.name),done:false};
    if(!previous.done) {
      const rows=rowPage(store,table,previous.n);
      for(const row of rows) previous.digest=advance(auth.key,previous.digest,row);
      previous.n+=rows.length;
      if(previous.n===state.expected[table.name]) {
        check(previous.digest===state.proofs[table.name],409,"逐行校验失败，目标保持关闭。");
        previous.done=true;
      } else check(rows.length,409,"目标行数不符。");
      state.checks[table.name]=previous;
      if(transferTables.every(t=>state.checks[t.name]?.done)) state.phase="verified";
      save(store,state);
    }
    return {verified:previous.done,next:previous.n,phase:state.phase};
  }
  if (["manifest","rows","export-proof","row-fragment"].includes(action)) {
    check(state.mode==="export" && state.phase==="frozen",409,"导出需要已冻结的源站。");
    drained(store,hasActive);
    if(action==="manifest") {
      check(!store.one("PRAGMA foreign_key_check"),409,"源数据库外键检查失败。");
      return {schema:notebookSchemaId,counts:counts(store),release:readMeta(store,"activeRelease"),publications:publications(store),id};
    }
    const table=getTable(data.table);
    if(action==="export-proof") {
      state.exportChecks ??= {};
      const proof=state.exportChecks[table.name] ?? {n:0,digest:seed(auth.key,id,table.name),done:false};
      if(!proof.done) {
        const part=rowPage(store,table,proof.n);
        for(const row of part) proof.digest=advance(auth.key,proof.digest,row);
        proof.n+=part.length;
        proof.done=proof.n===store.one("SELECT count(*) AS n FROM "+table.name).n;
        check(proof.done || part.length,409,"源表行数发生变化。");
        state.exportChecks[table.name]=proof;
        save(store,state);
      }
      return {done:proof.done,next:proof.n,digest:proof.done ? proof.digest : null};
    }
    if(action==="row-fragment") {
      const index=data.part;
      check(Number.isSafeInteger(index) && index>=0,400,"分段位置有误。");
      const [row]=rowPage(store,table,data.start,1);
      check(row,404,"导出记录不存在。");
      const raw=Buffer.from(JSON.stringify(row));
      check(index*PART_BYTES<raw.length,400,"分段越界。");
      return {bytes:raw.subarray(index*PART_BYTES,(index+1)*PART_BYTES).toString("base64")};
    }
    return {rows:rowPage(store,table,data.start).map(row=>{
      const raw=Buffer.from(JSON.stringify(row));
      return raw.length<=PAGE_BYTES ? row : partDescriptor(raw);
    })};
  }
  if (action==="resume") {
    if(state.mode==="import") {
      check(state.phase==="verified" && !readMeta(store,"activatedDate"),409,"完整逐表校验通过后才可开放。");
      if (state.publications) {
        for (const entry of state.publications.releases) {
          check(entry.version !== version || !entry.build || entry.build === runtime, 409, "恢复版本绑定了另一份运行包。");
          meta(store, "published:" + entry.version, entry.date);
          if (entry.build) meta(store, "build:" + entry.version, entry.build);
        }
      }
      activate(store,version,runtime);
      // Operational telemetry stays on its original installation. A restored
      // empty target can have been initialized well before it first serves students.
      if (readMeta(store,"operation-metrics-started")) meta(store,"operation-metrics-started",String(Date.now()));
    }
    clear(store,state);
    const result={active:true,release:readMeta(store,"activeRelease"),activatedDate:readMeta(store,"activatedDate")};
    meta(store,"lastTransfer",JSON.stringify({id,action,result}));
    return result;
  }
  reject(400,"未知维护动作。");
}

// This method is reachable via a private Durable Object RPC, never the student-facing fetch router.
export async function handleMigration(store,env,request,hasActive=()=>false,version=null,runtime=null,instance=null) {
  try {
    check(request.method==="POST",404,"未找到页面。");
    const proof=envelope(env,request);
    check(request.headers.get("Content-Type")?.split(";")[0]==="application/json",400,"请求格式无效。");
    const size=Number(request.headers.get("Content-Length"));
    check(Number.isFinite(size) && size<=MAX_BODY,413,"迁移批次过大。");
    const reader=request.body?.getReader();
    check(reader,400,"请求为空。");
    const chunks=[];
    let total=0;
    while(true) {
      const entry=await reader.read();
      if(entry.done) break;
      total+=entry.value.length;
      if(total>MAX_BODY) { await reader.cancel(); reject(413,"迁移批次过大。"); }
      chunks.push(Buffer.from(entry.value));
    }
    const raw=Buffer.concat(chunks);
    const auth=verifyBody(proof,raw);
    let data;
    try { data=JSON.parse(raw.toString("utf8")); } catch { reject(400,"迁移请求格式无效。"); }
    check(data && typeof data==="object" && !Array.isArray(data),400,"迁移请求格式无效。");
    const result=store.storage.transactionSync(()=>{
      store.sql.exec("DELETE FROM huihui_store_meta WHERE name GLOB 'nonce:*' AND CAST(value AS INTEGER)<?",auth.now-240);
      check(!readMeta(store,"nonce:"+auth.nonce),409,"签名请求已经使用。");
      meta(store,"nonce:"+auth.nonce,String(auth.now));
      return execute(store,data,auth,hasActive,version,runtime,instance);
    });
    return response(result);
  } catch(error) {
    // Query failures can contain input data; never return the underlying SQLite error.
    return response({error:error.transferError ? error.message : "维护操作失败，当前批次已撤销。"},error.transferError ? error.status : 409);
  }
}
