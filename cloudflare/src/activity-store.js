import {createHash} from "node:crypto";
import {HttpError} from "./http.js";
import {policy} from "./learning-policy.js";
import {pictureIds} from "./notebook.js";
import {operationSnapshot, recordActivitySafely, turnRef} from "./operation-metrics.js";

const DAY = 86400000, OFFSET = 8 * 3600000, RETENTION = 30 * DAY, BUCKET = 15 * 60000;
const MAX_EVENTS = 20000, MAX_AUDIT = 5000, MAX_DELIVERIES = 40000;
const actions = new Set(["login","active","rate_limit","solve","followup","practice_generated","practice_submitted",
  "solution_viewed","mastery","review","batch_exam","batch_homework"]);
const states = new Set(["success","failed","pending"]);
const reasons = new Set(["authentication","access_denied","region_restricted","not_configured","quota","rate_limit","rate_or_quota","invalid_output",
  "timeout","upstream_http","connection","request_rejected","refusal","duplicate_practice","internal","worker_restart","queue_full"]);
const subjects = new Set(policy.labels.choices.subject);
// Free-form classifications can contain quoted student text. Only exact curriculum terms may leave the notebook.
const topics = new Set("集合 函数 一次函数 二次函数 指数函数 对数函数 三角函数 导数 数列 等差数列 等比数列 不等式 方程 一元二次方程 平面向量 概率 条件概率 统计 平面几何 立体几何 解析几何 圆锥曲线 勾股定理 相似三角形 全等三角形 力学 运动学 牛顿运动定律 能量守恒 动量守恒 电路 电场 磁场 光学 热学 化学反应 化学平衡 氧化还原反应 电化学 有机化学 细胞 遗传 生态系统 阅读理解 文言文 现代文阅读 古诗鉴赏 写作 语法 时态 从句 完形填空 自然地理 人文地理 世界史 中国史 算法".split(" "));
const digest = (namespace,parts) => createHash("sha256").update(JSON.stringify([namespace,...parts])).digest("hex").slice(0,24);
const accountHash = uid => createHash("sha256").update("huihui.account_usage.v1:"+uid).digest("hex").slice(0,24);
const refPattern = /^[0-9a-f]{24}$/;
const safeReason = value => reasons.has(value) ? value : "";
const safeLabels = value => ({subject:subjects.has(value?.subject) ? value.subject : "",
  topics:[...new Set(Array.isArray(value?.topics) ? value.topics.filter(t=>topics.has(t)) : [])].slice(0,4)});
const goalThresholdSQL="CASE WHEN x.goal='first' THEN 60000 ELSE 300000 END";
// Returning to a report hours later is visible evidence, not hours of service latency.
const goalElapsedSQL=`MAX(COALESCE(x.available,CASE WHEN e.status='pending' THEN ? ELSE e.at END)-x.started,
  CASE WHEN x.mode='continuous' THEN COALESCE(x.client_ms,0) ELSE 0 END)`;
export const slowThresholdMs = action => action.startsWith("batch_") ? 300000 :
  ["practice_generated","practice_submitted"].includes(action) ? 120000 : 60000;

function dateRange(day) {
  if (typeof day!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400,"日期格式无效。");
  const midnight=Date.parse(day+"T00:00:00.000Z");
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0,10)!==day) throw new HttpError(400,"日期无效。");
  return [midnight-OFFSET,midnight-OFFSET+DAY];
}
function number(value,max,fallback) {
  if (value===undefined || value===null || value==="") return fallback;
  if (!/^\d{1,16}$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value)>max || Number(value)<1)
    throw new HttpError(400,"分页参数无效。");
  return Number(value);
}
function actorHash(actor) {
  if (typeof actor!=="string" || !actor.trim() || actor.length>320) throw new HttpError(403,"需要已验证的管理员身份。");
  return digest("huihui.activity.viewer.v1",[actor]);
}
function replyText(turn) {
  const r=turn?.reply;
  return [r?.answer,...(Array.isArray(r?.steps)?r.steps:[]),r?.tip].filter(x=>typeof x==="string" && x).join("\n\n");
}
function turnAction(e) {
  if (e.mode==="practice") return "practice_generated";
  if (e.mode==="grade") return e.reveal ? "solution_viewed" : "practice_submitted";
  return e.mode;
}
function metadata(row) {
  const labels=safeLabels({subject:row.subject,topics:JSON.parse(row.topics)});
  return {ref:row.ref,at:row.at,acceptedAt:row.accepted,accountRef:row.account_ref,action:row.action,status:row.status,
    reason:safeReason(row.reason),value:row.value,...labels,durationMs:row.status==="pending" ? null : Math.max(0,row.at-row.accepted),
    ...(row.batch_counts && {batchCounts:batchCounts(JSON.parse(row.batch_counts))})};
}
const countFields=["pages","items","correct","wrong","uncertain","suggestion","dismissed","corrected","confirmed"];
function batchCounts(input) {
  if (!input) return null;
  return Object.fromEntries(countFields.map(key=>[key,Number.isSafeInteger(input[key]) && input[key]>=0 &&
    input[key]<=(key==="pages" ? 12 : 96) ? input[key] : 0]));
}
function studyCounts() {
  const packet=()=>({materials:0,actions:0,...batchCounts({})});
  return {mastery:{familiar:0,unfamiliar:0},reviewCount:0,batches:{exam:packet(),homework:packet()}};
}
const setup = new WeakSet();
export class ActivityStore {
  constructor(store) {
    this.store=store;this.sql=store.sql;
    recordActivitySafely(()=>this.ensureSchema());
  }
  ensureSchema() {
    const store=this.store;
    if (setup.has(store)) return;
    store.storage.transactionSync(()=>{
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,ref TEXT NOT NULL UNIQUE,
        account_ref TEXT NOT NULL,action TEXT NOT NULL,status TEXT NOT NULL,accepted INTEGER NOT NULL,at INTEGER NOT NULL,
        reason TEXT NOT NULL,value TEXT NOT NULL,subject TEXT NOT NULL,topics TEXT NOT NULL,batch_counts TEXT,signal_at INTEGER NOT NULL DEFAULT 0,operation TEXT)`);
      this.sql.exec("INSERT OR IGNORE INTO huihui_store_meta(name,value) VALUES('activity-started',?)",String(Date.now()));
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_attempt_timing(
        ref TEXT NOT NULL REFERENCES activity_events(ref) ON DELETE CASCADE, attempt TEXT NOT NULL,
        started INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ref,attempt))`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_batch_experience(
        ref TEXT PRIMARY KEY REFERENCES activity_events(ref) ON DELETE CASCADE, started INTEGER NOT NULL,
        goal TEXT NOT NULL, available INTEGER, upload_ms INTEGER, seen INTEGER, mode TEXT, client_ms INTEGER)`);
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_batch_run ON activity_batch_experience(started)");
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_window ON activity_events(accepted)");
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_last_change ON activity_events(at)");
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_last_signal ON activity_events(signal_at) WHERE signal_at>0");
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_pending ON activity_events(status) WHERE status='pending'");
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_actor_window ON activity_events(account_ref,seq)");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_sources(ref TEXT PRIMARY KEY REFERENCES activity_events(ref) ON DELETE CASCADE,
        uid TEXT NOT NULL,rid TEXT NOT NULL,eid TEXT NOT NULL,bid TEXT NOT NULL)`);
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_record_sources ON activity_sources(uid,rid)");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_delivery(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ref TEXT NOT NULL REFERENCES activity_events(ref) ON DELETE CASCADE,status TEXT NOT NULL,at INTEGER NOT NULL,reason TEXT NOT NULL,value TEXT NOT NULL,batch_counts TEXT)`);
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_delivery_time ON activity_delivery(at)");
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_delivery_ref ON activity_delivery(ref)");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,ref TEXT NOT NULL,actor TEXT NOT NULL,
        action TEXT NOT NULL,at INTEGER NOT NULL)`);
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_audit_time ON activity_audit(at)");
    });
    setup.add(store);
  }
  // Student writes survive telemetry failures. A multi-signal cached answer commits as one capture.
  capture(event,terminal) {
    return recordActivitySafely(()=>terminal ? this.store.storage.transactionSync(()=>{
      this.track(event);return this.track(terminal);
    }) : this.track(event));
  }
  prune(now=Date.now()) {
    this.ensureSchema();
    const until=now-RETENTION;
    return this.store.storage.transactionSync(()=>{
      const claimed=this.sql.exec(`INSERT INTO huihui_store_meta(name,value) VALUES('activity-sweep',?)
        ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE CAST(value AS INTEGER)<=? RETURNING name`,
        String(now),now-3600000).toArray();
      if (!claimed.length) return;
      this.sql.exec("DELETE FROM activity_events WHERE accepted<?",until);
      this.sql.exec("DELETE FROM activity_delivery WHERE at<?",until);
      this.sql.exec("DELETE FROM activity_audit WHERE at<?",until);
    });
  }
  trim(table,cap,seq,now) {
    // Work is amortized, with a maximum of 127 rows above each hard budget between sweeps.
    if (seq%128!==1) return;
    if (table==="activity_events" && seq>cap) {
      const lost=this.store.one("SELECT max(accepted) AS cutoff FROM activity_events WHERE seq<=?",seq-cap)?.cutoff;
      if (lost) this.sql.exec(`INSERT INTO huihui_store_meta(name,value) VALUES('activity-cap-through',?)
        ON CONFLICT(name) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER)) AS TEXT)`,String(lost));
    }
    this.sql.exec(`DELETE FROM ${table} WHERE seq<=?`,seq-cap);
    const stamp=table==="activity_events" ? "accepted" : "at";
    this.sql.exec(`DELETE FROM ${table} WHERE ${stamp}<?`,now-RETENTION);
  }
  track({uid="",rid="",eid="",bid="",action,status="success",reason="",value="",at=Date.now(),ref,labels,batchCounts:counts}) {
    this.ensureSchema();
    if (!actions.has(action) || !states.has(status) || !Number.isSafeInteger(at) || at<1 ||
        ![uid,rid,eid,bid].every(id=>typeof id==="string" && id.length<=512)) throw new TypeError("无效的活动参数。");
    if (action==="active" && !uid) return null;
    ref ??= action==="active" ? digest("huihui.activity.active.v1",[uid,Math.floor(at/BUCKET)]) :
      rid && eid && ["solve","followup","practice_generated","practice_submitted","solution_viewed"].includes(action) ? turnRef(uid,rid,eid) : digest("huihui.activity.event.v1",[uid,action,crypto.randomUUID()]);
    if (!refPattern.test(ref)) throw new TypeError("无效的活动编号。");
    reason=safeReason(reason);value=action==="mastery" && ["familiar","unfamiliar"].includes(value) ? value :
      action.startsWith("batch_") && ["queued","processing","ready","failed"].includes(value) ? value : "";
    const safe=safeLabels(labels),batch=action.startsWith("batch_") && counts ? JSON.stringify(batchCounts(counts)) : null;
    return this.store.storage.transactionSync(()=>{
      const old=this.store.one(`SELECT e.action,e.status,s.uid,s.rid,s.eid,s.bid FROM activity_events e JOIN activity_sources s USING(ref) WHERE ref=?`,ref);
      if (old) {
        if (old.action!==action || old.uid!==uid || old.rid!==rid || old.eid!==eid || old.bid!==bid) throw new TypeError("活动编号冲突。");
        if (old.status===status || old.status==="success") {
          if (old.status===status && action.startsWith("batch_") && value) this.sql.exec("UPDATE activity_events SET value=?,batch_counts=? WHERE ref=? AND (value<>? OR batch_counts IS NOT ?)",value,batch,ref,value,batch);
          if (action==="active") this.sql.exec("UPDATE activity_events SET at=MAX(at,?) WHERE ref=?",at,ref);
          return ref;
        }
        this.sql.exec("UPDATE activity_events SET status=?,at=?,reason=?,value=?,batch_counts=? WHERE ref=?",status,at,reason,value,batch,ref);
      } else {
        const row=this.sql.exec(`INSERT INTO activity_events(ref,account_ref,action,status,accepted,at,reason,value,subject,topics,batch_counts)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING seq`,ref,uid?accountHash(uid):"",action,status,at,at,reason,value,safe.subject,JSON.stringify(safe.topics),batch).one();
        this.sql.exec("INSERT INTO activity_sources(ref,uid,rid,eid,bid) VALUES(?,?,?,?,?)",ref,uid,rid,eid,bid);
        this.trim("activity_events",MAX_EVENTS,row.seq,at);
      }
      if (status!=="pending") {
        const row=this.sql.exec("INSERT INTO activity_delivery(ref,status,at,reason,value,batch_counts) VALUES(?,?,?,?,?,?) RETURNING seq",ref,status,at,reason,value,batch).one();
        this.trim("activity_delivery",MAX_DELIVERIES,row.seq,at);
      }
      return ref;
    });
  }
  setLabels(uid,rid,labels) {
    const safe=safeLabels(labels);
    return recordActivitySafely(()=>{
      this.ensureSchema();
      this.sql.exec(`UPDATE activity_events SET subject=?,topics=? WHERE ref IN
        (SELECT ref FROM activity_sources WHERE uid=? AND rid=?)`,safe.subject,JSON.stringify(safe.topics),uid,rid);
    });
  }
  accounts() {
    return this.sql.exec("SELECT id,username FROM accounts ORDER BY username").toArray().map(a=>({accountRef:accountHash(a.id),accountName:a.username}));
  }
  list({day,accountRef,action,status,cursor,limit}={}) {
    this.ensureSchema();
    const size=number(limit,100,40),where=["e.accepted>=?"],params=[Date.now()-RETENTION];
    if (day) {where.push("e.accepted>=? AND e.accepted<?");params.push(...dateRange(day));}
    for (const [field,val,ok] of [["account_ref",accountRef,refPattern.test(accountRef)],["action",action,actions.has(action)],["status",status,states.has(status)]]) {
      if (!val) continue;
      if (!ok) throw new HttpError(400,"活动筛选条件无效。");
      where.push("e."+field+"=?");params.push(val);
    }
    if (cursor) {where.push("e.seq<?");params.push(number(cursor,Number.MAX_SAFE_INTEGER));}
    const withMetrics=this.metricExists();
    const operation=withMetrics ? `CASE WHEN m.ref IS NULL THEN e.operation ELSE ${operationSnapshot} END` : "e.operation";
    const rows=this.sql.exec(`SELECT e.*,a.username,${operation} AS operation_info FROM activity_events e JOIN activity_sources s USING(ref)
      ${withMetrics ? "LEFT JOIN operation_metrics m ON m.ref=e.ref" : ""}
      LEFT JOIN accounts a ON a.id=s.uid WHERE ${where.join(" AND ")} ORDER BY e.seq DESC LIMIT ?`,...params,size+1).toArray();
    const page=rows.slice(0,size);
    return {items:page.map(row=>({...metadata(row),accountName:row.username||"",operation:JSON.parse(row.operation_info)})),nextCursor:rows.length>size ? String(page.at(-1).seq) : null};
  }
  delivery({after=0,limit=100}={}) {
    this.ensureSchema();
    const cursor=after===0 ? 0 : number(after,Number.MAX_SAFE_INTEGER),size=number(limit,500,100);
    const rows=this.sql.exec(`SELECT d.seq,d.ref,d.status,d.at,d.reason,e.account_ref,e.action,e.accepted,d.value,d.batch_counts,e.subject,e.topics
      FROM activity_delivery d JOIN activity_events e USING(ref) WHERE d.seq>? AND d.at>=? ORDER BY d.seq LIMIT ?`,cursor,Date.now()-RETENTION,size).toArray();
    return {items:rows.map(r=>({seq:r.seq,...metadata(r)})),nextCursor:rows.at(-1)?.seq??cursor};
  }
  latestEvent(ref) {
    this.ensureSchema();
    const row=this.store.one(`SELECT e.*, (SELECT MAX(seq) FROM activity_delivery d WHERE d.ref=e.ref) AS last
      FROM activity_events e WHERE e.ref=?`,ref);
    return row && {seq:row.last ?? 0,...metadata(row)};
  }
  // Manual resumes retain the same ref. Bound this run by delivery sequence, even
  // if cron is processing several completed runs together. Never count queue time.
  processingTime({ref,seq,at},first) {
    const previous=this.store.one("SELECT at FROM activity_delivery WHERE ref=? AND seq<? ORDER BY seq DESC LIMIT 1",ref,seq);
    const spans=this.sql.exec(`SELECT started,CASE WHEN json_valid(body) THEN json_extract(body,'$.finishedAt') END AS finished
      FROM activity_attempt_timing WHERE ref=? AND started>=? AND started<=? ORDER BY started`,
      ref,previous?.at ?? 0,at).toArray();
    let end=0,ms=0,firstMs=null,measured=false,partial=false;
    for (const {started,finished} of spans) {
      if (!Number.isSafeInteger(started) || !Number.isSafeInteger(finished) || finished<started) {
        partial=true;
        continue;
      }
      if (previous && finished<=previous.at) continue;
      // Parallel page groups overlap. The final diagnostic can land just after
      // the result commits, so clip that interval instead of dropping it.
      const left=Math.max(end,started),right=Math.min(at,finished);
      if (Number.isSafeInteger(first) && first>=left && first<=right && first<at) firstMs=ms+first-left;
      ms+=Math.max(0,right-left);
      end=Math.max(end,right);
      measured=true;
    }
    return measured ? {ms,firstMs:partial?null:firstMs,partial} : null;
  }
  metricExists() { return !!this.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operation_metrics'"); }
  operation(ref) {
    if (!this.metricExists()) return null;
    return this.store.one(`SELECT accepted AS acceptedAt,first_output AS firstOutputAt,completed AS completedAt,retries,
      recovered,error_visible AS errorVisible,manual_retry AS manualRetry,answer_visible AS answerVisible FROM operation_metrics WHERE ref=?`,ref) || null;
  }
  reviewCheckpoint(ref,started,goal,available) {
    if (!Number.isSafeInteger(started)) return;
    recordActivitySafely(()=>this.sql.exec(`INSERT INTO activity_batch_experience(ref,started,goal,available) VALUES(?,?,?,?)
      ON CONFLICT(ref) DO UPDATE SET available=excluded.available
      WHERE activity_batch_experience.available IS NULL AND excluded.available IS NOT NULL`,ref,started,goal,available));
  }
  reviewFeedback(uid,data) {
    const {batchId,startedAt,signal,elapsedMs,mode,deliveryLagMs}=data;
    const duration=n=>Number.isSafeInteger(n) && n>=0 && n<=7*DAY;
    const upload=signal==="batch_uploaded";
    const keys=upload?["batchId","startedAt","signal","elapsedMs"]:["batchId","startedAt","signal","mode","elapsedMs","deliveryLagMs"];
    if (!Object.keys(data).every(k=>keys.includes(k)) || typeof batchId!=="string" || batchId.length!==36 ||
        !Number.isSafeInteger(startedAt) || (!upload && (!["continuous","returned"].includes(mode) || !duration(deliveryLagMs))) ||
        (elapsedMs!=null ? !duration(elapsedMs) : upload || mode==="continuous")) throw new HttpError(400,"批改回执格式无效。");
    this.ensureSchema();
    const row=this.store.one(`SELECT x.ref,x.available FROM activity_batch_experience x JOIN activity_sources s USING(ref)
      WHERE s.uid=? AND s.bid=? AND x.started=?`,uid,batchId,startedAt);
    if (!row) return;
    if (upload) this.sql.exec("UPDATE activity_batch_experience SET upload_ms=? WHERE ref=? AND upload_ms IS NULL",elapsedMs,row.ref);
    else if (row.available!=null) {
      const seen=Math.max(row.available,Date.now()-deliveryLagMs);
      this.sql.exec(`UPDATE activity_batch_experience SET seen=?,mode=?,client_ms=? WHERE ref=? AND (seen IS NULL OR seen>?)`,
        seen,mode,elapsedMs??null,row.ref,seen);
    }
  }
  source(ref) {
    this.ensureSchema();
    if (!refPattern.test(ref)) return null;
    return this.store.one(`SELECT e.*,s.uid,s.rid,s.eid,s.bid,a.username FROM activity_events e JOIN activity_sources s USING(ref)
      LEFT JOIN accounts a ON s.uid=a.id WHERE ref=? AND accepted>=?`,ref,Date.now()-RETENTION);
  }
  material(row) {
    const empty={question:"",recognizedQuestion:"",message:"",answer:"",pictures:[],history:[],available:false};
    if (row.bid) {
      const stored=this.store.one("SELECT body FROM study_batches WHERE uid=? AND id=?",row.uid,row.bid);
      if (!stored) return empty;
      const b=JSON.parse(stored.body),pages=b.pages || [];
      const ids=new Set(pages.map(p=>p.pictureId));
      for (const c of b.items||[]) {
        if (c.confirmationPictureId) ids.add(c.confirmationPictureId);
        for (const entry of c.corrections||[]) if (entry.pictureId) ids.add(entry.pictureId);
        for (const entry of c.rechecks||[]) if (entry.pictureId) ids.add(entry.pictureId);
      }
      if (b._job?.pictureId) ids.add(b._job.pictureId);
      return {...empty,available:true,question:b.title,pictures:[...ids].map(id=>({id})),batch:{kind:b.kind,status:b.status,pages:pages.length,
        items:(b.items || []).map(i=>({number:i.number,question:i.question,studentAnswer:i.studentAnswer,answer:i.feedback}))}};
    }
    if (!row.rid) return {...empty,available:true};
    const item=this.store.get(row.uid,row.rid);
    if (!item) return empty;
    const events=Array.isArray(item.events)?item.events:[],pos=events.findIndex(e=>e.id===row.eid),turn=events[pos];
    if (row.eid && !turn) return empty;
    const visible=pos<0 ? [] : events.slice(0,pos+1),ids=new Set([...pictureIds(item),...visible.flatMap(pictureIds)]);
    return {...empty,available:true,question:item.question,recognizedQuestion:item.recognizedQuestion||"",message:turn?.message||"",
      answer:replyText(turn),pictures:[...ids].map(id=>({id})),history:visible.map(e=>({action:turnAction(e),message:e.message||"",answer:replyText(e)}))};
  }
  recordView(ref,actor,action) {
    const at=Date.now(),seq=this.sql.exec("INSERT INTO activity_audit(ref,actor,action,at) VALUES(?,?,?,?) RETURNING seq",ref,actor,action,at).one().seq;
    this.trim("activity_audit",MAX_AUDIT,seq,at);
  }
  detail(ref,actor) {
    const viewer=actorHash(actor),row=this.source(ref);
    if (!row) return null;
    const result={...metadata(row),accountName:row.username||"",operation:this.operation(ref) || JSON.parse(row.operation),...this.material(row)};
    result.batchExperience=this.store.one(`SELECT goal,started,available,upload_ms AS uploadMs,seen,mode,client_ms AS clientMs
      FROM activity_batch_experience WHERE ref=?`,ref) || null;
    result.attempts = this.sql.exec("SELECT body FROM activity_attempt_timing WHERE ref=? ORDER BY started,attempt",ref)
      .toArray().map(row=>JSON.parse(row.body));
    this.recordView(ref,viewer,"detail");return result;
  }
  image(ref,id,actor) {
    const viewer=actorHash(actor),row=this.source(ref);
    if (!row || (!row.rid && !row.bid) || !this.material(row).pictures.some(p=>p.id===id)) return null;
    const table=row.bid ? "study_batch_pictures" : "record_pictures",key=row.bid ? "bid" : "rid";
    if (!this.store.one(`SELECT 1 FROM ${table} WHERE uid=? AND ${key}=? AND pid=?`,row.uid,row.bid||row.rid,id)) return null;
    const bytes=this.store.picture(row.uid,id);
    if (bytes) this.recordView(ref,viewer,"image");
    return bytes;
  }
  audit({cursor,limit}={}) {
    this.ensureSchema();
    const size=number(limit,100,40),before=number(cursor,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER);
    const rows=this.sql.exec("SELECT seq,at,ref,actor,action FROM activity_audit WHERE seq<? AND at>=? ORDER BY seq DESC LIMIT ?",before,Date.now()-RETENTION,size+1).toArray();
    return {items:rows.slice(0,size).map(({seq,...r})=>r),nextCursor:rows.length>size ? String(rows[size-1].seq) : null};
  }
  signalsSQL() {
    const has=this.metricExists();
    const fields={retries:"retries",error_visible:"errorVisible",manual_retry:"manualRetry",answer_visible:"answerVisible",recovered:"recovered"};
    return {join:has ? "LEFT JOIN operation_metrics m ON m.ref=e.ref" : "",
      field:k=>`COALESCE(${has ? "m."+k+"," : ""}json_extract(e.operation,'$.${fields[k]}'),0)`,
      elapsed:"MAX(0,CASE WHEN e.status='pending' THEN ? ELSE e.at END - e.accepted)",
      threshold:"CASE WHEN e.action IN ('batch_exam','batch_homework') THEN 300000 WHEN e.action IN ('practice_generated','practice_submitted') THEN 120000 ELSE 60000 END"};
  }
  incidentSignals(now=Date.now(),{after=0,limit=200}={}) {
    this.ensureSchema();
    const cursor=after===0 ? 0 : number(after,Number.MAX_SAFE_INTEGER),size=number(limit,500,200);
    const {join,field,elapsed,threshold}=this.signalsSQL();
    const rateLimited=join ? `EXISTS(SELECT 1 FROM operation_causes c WHERE c.ref=e.ref AND c.reason IN ('rate_limit','rate_or_quota'))` : "0";
    const rows=this.sql.exec(`SELECT * FROM (SELECT e.seq,e.ref,e.account_ref AS accountRef,e.action,e.at,e.status,e.reason,
      x.goal AS goal,(x.available IS NOT NULL OR e.status<>'pending') AS goalEnded,
      CASE WHEN x.goal IS NOT NULL THEN ${goalElapsedSQL} END AS goalMs,${goalThresholdSQL} AS goalThreshold,
      ${rateLimited} AS rateLimited,${elapsed} AS durationMs,${threshold} AS threshold,${field('error_visible')} AS errorVisible,${field('manual_retry')} AS manualRetry,
      ${field('recovered')} AS recovered FROM activity_events e ${join} LEFT JOIN activity_batch_experience x USING(ref) WHERE e.seq>? AND e.accepted>=?
      AND (e.at>=? OR e.signal_at>=? OR e.status='pending') AND e.action IN
      ('solve','followup','practice_generated','practice_submitted','solution_viewed','batch_exam','batch_homework','rate_limit'))
      WHERE status='failed' OR action='rate_limit' OR (goal IS NULL AND durationMs>=threshold) OR goalMs>=goalThreshold OR errorVisible OR manualRetry OR recovered OR rateLimited
      ORDER BY seq LIMIT ?`,now,now,cursor,now-RETENTION,now-DAY,now-DAY,size+1).toArray();
    return {items:rows.slice(0,size).map(({threshold,...r})=>r),nextCursor:rows.length>size ? rows[size-1].seq : null};
  }
  daily(day) {
    this.ensureSchema();
    const [start,end]=dateRange(day),now=Date.now(),{join,field,elapsed,threshold}=this.signalsSQL();
    const timing=()=>({firstLoginAt:null,lastLoginAt:null,firstActiveAt:null,lastActiveAt:null,activeBuckets:0});
    const signals=()=>({retries:0,manualRetry:0,errorVisible:0,answerVisible:0,recovered:0,longWait:0});
    const startOfCollection=Number(this.store.one("SELECT value FROM huihui_store_meta WHERE name='activity-started'").value);
    const lostThrough=Number(this.store.one("SELECT value FROM huihui_store_meta WHERE name='activity-cap-through'")?.value || 0);
    const report={day,total:0,activeAccounts:0,counts:{},statuses:{pending:0,success:0,failed:0},subjects:{},topics:{},reasons:{},accounts:[],...timing(),...signals(),...studyCounts(),
      truncated:start<now-RETENTION || start<startOfCollection || start<=lostThrough};
    const rows=this.sql.exec(`SELECT e.account_ref AS accountRef,e.action,e.status,e.reason,e.value,e.subject,e.topics,count(*) AS n,
      min(e.accepted) AS firstAt,max(e.accepted) AS lastAccepted,max(e.at) AS lastAt,SUM(${field('retries')}) AS retries,SUM(${field('error_visible')}) AS errorVisible,
      SUM(${field('manual_retry')}) AS manualRetry,SUM(${field('answer_visible')}) AS answerVisible,SUM(${field('recovered')}) AS recovered,
      SUM(CASE WHEN e.action IN ('solve','followup','practice_generated','practice_submitted','solution_viewed','batch_exam','batch_homework')
        AND (CASE WHEN x.goal IS NOT NULL THEN ${goalElapsedSQL}>=${goalThresholdSQL} ELSE ${elapsed}>=${threshold} END)
        THEN 1 ELSE 0 END) AS longWait FROM activity_events e ${join} LEFT JOIN activity_batch_experience x USING(ref)
      WHERE e.accepted>=? AND e.accepted<? GROUP BY e.account_ref,e.action,e.status,e.reason,e.value,e.subject,e.topics`,now,now,Math.max(start,now-RETENTION),end);
    const accts=new Map(),active=new Set();
    for (const row of rows) {
      let account=accts.get(row.accountRef);
      if (row.accountRef && !account) {account={accountRef:row.accountRef,total:0,counts:{},subjects:{},topics:{},statuses:{pending:0,success:0,failed:0},...timing(),...signals(),...studyCounts()};accts.set(row.accountRef,account);}
      const engaged=row.accountRef && row.action!=="rate_limit" && (row.action!=="login" || row.status==="success");
      if (engaged) active.add(row.accountRef);
      for (const scope of account?[report,account]:[report]) {
        scope.total+=row.n;scope.counts[row.action]=(scope.counts[row.action]||0)+row.n;
        scope.statuses[row.status]+=row.n;
        if (row.status==="success" && row.action==="mastery" && Object.hasOwn(scope.mastery,row.value)) scope.mastery[row.value]+=row.n;
        if (row.status==="success" && row.action==="review") scope.reviewCount+=row.n;
        if (subjects.has(row.subject)) scope.subjects[row.subject]=(scope.subjects[row.subject]||0)+row.n;
        for (const term of JSON.parse(row.topics)) if (topics.has(term)) scope.topics[term]=(scope.topics[term]||0)+row.n;
        for (const key of Object.keys(signals())) scope[key]+=row[key];
        if (row.action==="active") scope.activeBuckets+=row.n;
        if (engaged) {
          scope.firstActiveAt=Math.min(scope.firstActiveAt??Infinity,row.firstAt);
          scope.lastActiveAt=Math.max(scope.lastActiveAt??0,Math.min(end-1,row.action==="active" ? row.lastAt : row.lastAccepted));
        }
        if (row.action==="login" && row.status==="success") {
          scope.firstLoginAt=Math.min(scope.firstLoginAt??Infinity,row.firstAt);scope.lastLoginAt=Math.max(scope.lastLoginAt??0,row.lastAt);
        }
      }
      if (row.reason && reasons.has(row.reason)) report.reasons[row.reason]=(report.reasons[row.reason]||0)+row.n;
    }
    // Latest packet snapshot within this acceptance cohort. Append, correction and confirmation on the
    // same packet count as distinct actions, but never duplicate the material, pages or question totals.
    const packets=this.sql.exec(`SELECT account_ref,action,batch_counts,actions FROM (SELECT e.account_ref,e.action,e.batch_counts,
      row_number() OVER(PARTITION BY s.uid,s.bid ORDER BY e.seq DESC) AS rank,
      count(*) OVER(PARTITION BY s.uid,s.bid) AS actions FROM activity_events e JOIN activity_sources s USING(ref)
      WHERE e.accepted>=? AND e.accepted<? AND e.action IN ('batch_exam','batch_homework') AND s.bid<>'') WHERE rank=1`,Math.max(start,now-RETENTION),end);
    for (const row of packets) {
      const kind=row.action==="batch_exam" ? "exam" : "homework",counts=batchCounts(JSON.parse(row.batch_counts));
      for (const scope of [report,accts.get(row.account_ref)].filter(Boolean)) {
        const packet=scope.batches[kind];packet.materials++;packet.actions+=row.actions;
        if (counts) for (const key of countFields) packet[key]+=counts[key];
      }
    }
    report.reviewGoals=this.sql.exec(`SELECT x.goal,count(*) AS runs,count(x.seen) AS shown,
      sum(CASE WHEN x.mode='continuous' THEN 1 ELSE 0 END) AS continuous,
      sum(CASE WHEN ${goalElapsedSQL}>=${goalThresholdSQL} THEN 1 ELSE 0 END) AS slow
      FROM activity_batch_experience x JOIN activity_events e USING(ref) WHERE e.accepted>=? AND e.accepted<? GROUP BY x.goal`,
      now,Math.max(start,now-RETENTION),end).toArray();
    report.activeAccounts=active.size;report.accounts=[...accts.values()];return report;
  }
}
export {safeLabels as safeActivityLabels};
