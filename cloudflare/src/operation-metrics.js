import { createHash } from "node:crypto";
import { HttpError } from "./http.js";
import { errorCategory } from "./model-diagnostics.js";

const DAY = 86400000;
const INCIDENT_WINDOW = 60 * 60 * 1000;
const adminCauses = new Set(["authentication", "access_denied", "not_configured", "quota"]);
const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
const signals = new Map([["error_visible", "error_visible"], ["manual_retry", "manual_retry"], ["answer_visible", "answer_visible"]]);

// Same opaque key as the model-attempt log; no student id, prompt or answer enters the ledger.
export const turnRef = (uid, rid, eid) => digest(["huihui.model_attempt.v1", uid, rid, eid]);
export const backgroundRef = (lane, uid, rid, eid, input) => digest(["background.v1", lane, uid, rid, eid, input]);

// Keep precisely the fields shown in the activity dashboard after weekly diagnostics expire.
export const operationSnapshot = `json_object('acceptedAt',m.accepted,'firstOutputAt',m.first_output,
  'completedAt',m.completed,'retries',m.retries,'recovered',m.recovered,'errorVisible',m.error_visible,
  'manualRetry',m.manual_retry,'answerVisible',m.answer_visible)`;

let lastCaptureWarning = -Infinity;
export function recordActivitySafely(write) {
  try { return write(); }
  catch {
    const now=Date.now();
    if (now-lastCaptureWarning>=60000) {
      lastCaptureWarning=now;
      console.warn({message:"huihui.activity_capture_unavailable"});
    }
    return null;
  }
}

// Private diagnostic rows share the activity retention period through the foreign key.
export function recordAttemptTiming(store, ref, timing) {
  recordActivitySafely(() => store.sql.exec(
    "INSERT OR REPLACE INTO activity_attempt_timing(ref,attempt,started,body) VALUES(?,?,?,?)",
    ref, timing.attempt, timing.startedAt, JSON.stringify(timing)));
}

export class OperationMetrics {
  constructor(store, version = "unknown") {
    this.store = store;
    this.version = version;
    this.sql = store.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS operation_metrics(
      ref TEXT PRIMARY KEY, action TEXT NOT NULL, version TEXT NOT NULL, accepted INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', retries INTEGER NOT NULL DEFAULT 0,
      run_retried INTEGER NOT NULL DEFAULT 0, recovered INTEGER NOT NULL DEFAULT 0,
      error_visible INTEGER NOT NULL DEFAULT 0, manual_retry INTEGER NOT NULL DEFAULT 0,
      answer_visible INTEGER NOT NULL DEFAULT 0, first_output INTEGER, completed INTEGER)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS operation_metrics_window ON operation_metrics(accepted)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS operation_causes(
      ref TEXT NOT NULL REFERENCES operation_metrics(ref) ON DELETE CASCADE, reason TEXT NOT NULL,
      attempts INTEGER NOT NULL, PRIMARY KEY(ref, reason))`);
    this.sql.exec("INSERT OR IGNORE INTO huihui_store_meta(name,value) VALUES('operation-metrics-started',?)", String(Date.now()));
    this.sql.exec(`CREATE TABLE IF NOT EXISTS model_calls(
      task TEXT NOT NULL, at INTEGER NOT NULL, version TEXT NOT NULL, stage TEXT NOT NULL,
      model TEXT NOT NULL, effort TEXT, elapsed INTEGER, status INTEGER, pages INTEGER,
      input INTEGER, cached INTEGER, output INTEGER, usd REAL, response_hash TEXT)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS model_calls_window ON model_calls(at)");
    this.nextCleanup = 0;
  }

  accept(ref, action, now = Date.now()) {
    if (now >= this.nextCleanup) {
      recordActivitySafely(()=>{
        if (this.store.one("SELECT 1 FROM sqlite_master WHERE name='activity_events'")) {
          this.sql.exec(`UPDATE activity_events SET operation=${operationSnapshot} FROM operation_metrics m
            WHERE m.accepted<? AND m.ref=activity_events.ref`,now - 16*DAY);
        }
      });
      this.sql.exec("DELETE FROM operation_metrics WHERE accepted < ?", now - 16 * DAY);
      recordActivitySafely(() => this.sql.exec("DELETE FROM model_calls WHERE at < ?", now - 16 * DAY));
      this.nextCleanup = now + DAY;
    }
    this.sql.exec(`INSERT INTO operation_metrics(ref,action,version,accepted) VALUES(?,?,?,?)
      ON CONFLICT(ref) DO UPDATE SET state='pending',run_retried=0,completed=NULL
      WHERE operation_metrics.state IN ('failed','cancelled','confirmation')`, ref, action, this.version, now);
  }

  // The callback is local to one invocation. It must not retain the request,
  // image bytes, a student identifier or provider text in diagnostic storage.
  meter(env, task, stage) {
    return {OPENAI_API_KEY:env.OPENAI_API_KEY, SHITI_PROVIDER:env.SHITI_PROVIDER,
      HUIHUI_BASE_URL:env.HUIHUI_BASE_URL, HUIHUI_MODEL:env.HUIHUI_MODEL, HUIHUI_API_KEY:env.HUIHUI_API_KEY,
      measure:call => recordActivitySafely(() => {
      const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
      const input = number(call.usage?.input_tokens), output = number(call.usage?.output_tokens);
      const cached = number(call.usage?.input_tokens_details?.cached_tokens);
      let price;
      try { price = JSON.parse(env.MODEL_USD_PER_MILLION || "{}")[call.model]; } catch {}
      const priced = input !== null && output !== null && cached !== null && cached <= input &&
        [price?.input,price?.cached,price?.output].every(n => Number.isFinite(n) && n >= 0);
      const cost = priced ? ((input-cached)*price.input + cached*price.cached + output*price.output)/1e6 : null;
      this.sql.exec("INSERT INTO model_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", task, call.at, this.version,
        stage.startsWith("homework_") || stage.startsWith("exam_") ? stage : call.stage || stage, call.model, call.effort || null, call.elapsed, call.status, call.pages,
        input,cached,output,cost,call.responseId ? digest([task,call.responseId]) : null);
    })};
  }

  cause(ref, reason) {
    this.sql.exec(`INSERT INTO operation_causes(ref,reason,attempts)
      SELECT ref,?,1 FROM operation_metrics WHERE ref=?
      ON CONFLICT(ref,reason) DO UPDATE SET attempts=attempts+1`, reason, ref);
    if (adminCauses.has(reason)) queueMicrotask(() => this.alertIfRecorded(ref, reason));
  }

  alertIfRecorded(ref, reason) {
    // Claim after the enclosing learning transaction has settled. A rolled-back
    // failure must not spend the alert window; a restarted Worker shares the same claim.
    const now = Date.now();
    const claim = this.sql.exec(`INSERT INTO huihui_store_meta(name,value)
      SELECT ?,? WHERE EXISTS(SELECT 1 FROM operation_causes WHERE ref=? AND reason=?)
      ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE CAST(value AS INTEGER)<=?
      RETURNING name`, "last-operation-alert:"+reason, String(now), ref, reason, now-INCIDENT_WINDOW);
    if (claim.toArray().length) {
      console.warn({message:"huihui.administrator_incident", reason, suppressionMinutes:60});
    }
  }

  retry(ref, error, restarted = false) {
    this.sql.exec("UPDATE operation_metrics SET retries=retries+1,run_retried=1 WHERE ref=?", ref);
    this.cause(ref, restarted ? "worker_restart" : errorCategory(error));
  }

  cancel(ref) {
    this.sql.exec("UPDATE operation_metrics SET state='cancelled',completed=? WHERE ref=? AND state='pending'", Date.now(),ref);
  }

  closeOrphans(action) {
    this.sql.exec("UPDATE operation_metrics SET state='cancelled',completed=? WHERE action=? AND state='pending'", Date.now(),action);
  }

  awaitConfirmation(ref) {
    this.sql.exec("UPDATE operation_metrics SET state='confirmation' WHERE ref=?",ref);
  }

  firstOutput(ref) {
    this.sql.exec("UPDATE operation_metrics SET first_output=? WHERE ref=? AND first_output IS NULL", Date.now(), ref);
  }

  finish(ref, failed, cause) {
    const now = Date.now();
    this.sql.exec(`UPDATE operation_metrics SET state=?, completed=?,
      first_output=CASE WHEN ? THEN first_output ELSE COALESCE(first_output,?) END,
      recovered=CASE WHEN run_retried=1 AND ?=0 THEN 1 ELSE recovered END WHERE ref=?`,
      failed ? "failed" : "success", now, Number(failed), now, Number(failed), ref);
    if (failed) this.cause(ref, cause === "worker_restart" ? cause : errorCategory(cause));
  }

  // No new operation for an unchanged record. A lost acknowledgement can still mark its original write.
  confirmedWrite(action, parts, retried, changed) {
    const ref = digest(["write.v1", action, ...parts]);
    if (changed) this.accept(ref, action);
    this.sql.exec(`UPDATE operation_metrics SET state='success',completed=COALESCE(completed,?),
      retries=MAX(retries,?),recovered=MAX(recovered,?) WHERE ref=?`, Date.now(), Number(retried), Number(retried), ref);
  }

  // UPDATE-only. Fabricated or cross-account ids cannot allocate rows or return an existence oracle.
  feedback(uid, body) {
    const { recordId, eventId, signal } = body;
    const column = signals.get(signal);
    const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
    if (!column || typeof recordId !== "string" || typeof eventId !== "string" || !id.test(recordId) ||
        !id.test(eventId) || Object.keys(body).length !== 3) throw new HttpError(400, "学习反馈格式无效。");
    let ref = turnRef(uid, recordId, eventId);
    if (signal === "answer_visible" && !this.store.one("SELECT 1 FROM operation_metrics WHERE ref=?", ref)) {
      // A collected chat answer can be read from its notebook copy without a second model operation.
      // Keep locally accepted solves and explicit retry signals on the operation that received them.
      const source = this.store.mirroredAnswerSource(uid, recordId, eventId);
      if (!source) return;
      ref = turnRef(uid, ...source);
    }
    const completed = signal === "answer_visible" ? " AND state='success'" : "";
    const changed=this.sql.exec("UPDATE operation_metrics SET "+column+"=1 WHERE ref=? AND "+column+"=0"+completed+" RETURNING ref",ref).toArray();
    if (changed.length) recordActivitySafely(()=>{
      if (this.store.one("SELECT 1 FROM sqlite_master WHERE name='activity_events'"))
        this.sql.exec("UPDATE activity_events SET signal_at=? WHERE ref=?",Date.now(),ref);
    });
  }
}

export function operationReport(store, period, now = Date.now()) {
  const end = period === "previous" ? now - 7 * DAY : now;
  const start = end - 7 * DAY;
  const since = store.one("SELECT value FROM huihui_store_meta WHERE name='operation-metrics-started'");
  if (!since) return {available:false};
  const where = "accepted>=? AND accepted<?";
  const groups = store.sql.exec(`SELECT action,COUNT(*) AS accepted,
    SUM(state='pending') AS unfinished,SUM(state='failed') AS failed,SUM(state='success') AS successful,
    SUM(retries>0) AS retried,SUM(retries) AS retries,SUM(recovered) AS recovered,
    SUM(error_visible) AS errorVisible,SUM(manual_retry) AS manualRetry,SUM(answer_visible) AS answerVisible
    FROM operation_metrics WHERE ${where} GROUP BY action ORDER BY action`, start,end).toArray();
  // Replayed upstream receipts count as calls, but not a second token charge.
  const usage = store.sql.exec(`WITH calls AS (
      SELECT *, CASE WHEN response_hash IS NULL THEN 1 ELSE
        ROW_NUMBER() OVER(PARTITION BY response_hash ORDER BY at,rowid) END AS seq
      FROM model_calls WHERE at>=? AND at<?)
    SELECT task,version,stage,model,effort,COUNT(*) AS calls,SUM(seq>1) AS replayed,
      SUM(status<>200) AS failed,SUM(pages) AS pages,SUM(elapsed) AS elapsedMs,
      SUM(CASE WHEN seq=1 THEN input END) AS inputTokens,SUM(CASE WHEN seq=1 THEN cached END) AS cachedTokens,
      SUM(CASE WHEN seq=1 THEN output END) AS outputTokens,SUM(CASE WHEN seq=1 THEN usd END) AS estimatedUsd,
      SUM(seq=1 AND (input IS NULL OR output IS NULL)) AS missingUsage,
      SUM(seq=1 AND usd IS NULL) AS unpriced
      FROM calls GROUP BY task,version,stage,model,effort ORDER BY MIN(at)`,start,end).toArray();
  const background = store.sql.exec(`SELECT action,state,COUNT(*) AS count FROM operation_metrics
    WHERE ${where} AND action IN ('intake','label') GROUP BY action,state ORDER BY action,state`,start,end).toArray();
  const versions = store.sql.exec(`SELECT version,COUNT(*) AS accepted FROM operation_metrics WHERE ${where}
    GROUP BY version ORDER BY version`,start,end).toArray();
  const causes = store.sql.exec(`SELECT action, reason, count(*) AS affected, sum(attempts) AS failedAttempts
    FROM operation_metrics JOIN operation_causes USING(ref) WHERE ${where}
    GROUP BY action,reason ORDER BY affected DESC,failedAttempts DESC,action,reason`, start,end).toArray();
  const latency = [];
  for (const field of ["first_output", "completed"]) {
    const rows = store.sql.exec(`WITH ranked AS (SELECT action,${field}-accepted AS ms,
      ROW_NUMBER() OVER(PARTITION BY action ORDER BY ${field}-accepted) AS pos,
      COUNT(*) OVER(PARTITION BY action) AS n FROM operation_metrics
      WHERE ${where} AND ${field} IS NOT NULL ${field === "completed" ? "AND state='success'" : ""})
      SELECT action,n,MAX(CASE WHEN pos=(n+1)/2 THEN ms END) AS p50Ms,
      MAX(CASE WHEN pos=(95*n+99)/100 THEN ms END) AS p95Ms FROM ranked GROUP BY action,n ORDER BY action`, start,end);
    latency.push(...Array.from(rows, row => ({metric:field,...row})));
  }
  // The database already orders equal counts by affected operations and stable labels.
  const causesByFailedAttempts = [...causes].sort((a,b) => b.failedAttempts-a.failedAttempts);
  return {available:true, from:new Date(start).toISOString(), toExclusive:new Date(end).toISOString(),
    collectingSince:new Date(Number(since.value)).toISOString(), completeCoverage:start >= Number(since.value),
    usage, background, versions, groups, causes, causesByFailedAttempts, latency, administratorIncidents:causes.filter(row => adminCauses.has(row.reason))};
}
