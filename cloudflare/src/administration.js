import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { accountName, strip } from "./account-name.js";
import { policy } from "./learning-policy.js";
import { questionBody } from "../../web/question-body.js";
import { confirmedLabels, pictureIds } from "./notebook.js";
import { repairPlan, repairQuestions } from "./batch-repair.js";

import { Batches } from "./batches.js";
import { HttpError } from "./http.js";
import { backgroundRef, operationReport } from "./operation-metrics.js";

const fields = {
  "operation-report": ["period"], list: [], inspect: ["uid", "username"], stages: ["uid", "username", "records"],
  add: ["uid", "username", "lookup", "salt", "verifier"],
  passwd: ["uid", "username", "revision", "salt", "verifier"],
  disable: ["uid", "username", "revision"], enable: ["uid", "username", "revision"], revoke: ["uid", "username", "revision"],
  "set-stage": ["uid", "username", "revision", "records", "expectedStages", "stage"],
  "clean-photo-question": ["uid","username","revision","recordId","beforeSha256","afterSha256","dryRun"],
  "resume-batch-action":["uid","username","revision","batchId","holdId"],
  "resume-batch-review":["uid","username","revision","batchId","reviewToken"],
  "repair-batch-questions": ["uid","username","revision","batchId","items","dryRun"],
};
const sha = value => createHash("sha256").update(value).digest("hex");
const identifier = v => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(v);
const baseFields = ["action", "id", "schema", "command"];

function check(ok, status, message) {
  if (!ok) throw Object.assign(new Error(message), {status, transferError:true});
}

function recoverBatchAction(store,data) {
  try {
    return new Batches(store).recoverAccess(data.uid,data.batchId,data.holdId);
  } catch (error) {
    if (error instanceof HttpError) check(false,error.status,error.message);
    throw error;
  }
}

// Only the exact paused review inspected in this admin window can be requeued.
// Keep the student's retry path (including capacity, receipts and activity) intact.
function recoverBatchReview(store,data) {
  const {uid,batchId,revision,reviewToken}=data;
  const once="admin-review-resumed:"+sha(JSON.stringify([uid,batchId]));
  check(!store.one("SELECT 1 FROM huihui_store_meta WHERE name=?",once),409,"管理员已恢复过这份作业。");
  const row=store.one("SELECT body FROM study_batches WHERE uid=? AND id=?",uid,batchId);
  check(row,404,"指定账号下找不到这份作业。");
  const batch=JSON.parse(row.body), job=batch._job;
  check(batch.id===batchId && batch.kind==="homework" && batch.status==="failed" &&
    ["temporary","verification"].includes(batch.issue) && Array.isArray(batch.pages) && batch.pages.length===1 &&
    batch.pagesCompleted===0 && job?.action==="review" && job.groups==null && job.token==null && job.due===0 && job.cursor===0 &&
    Number.isSafeInteger(job.outputRevision) && job.outputRevision>=3 &&
    Number.isSafeInteger(job.startedAt) && job.startedAt>0 && Number.isSafeInteger(job.stoppedAt) &&
    job.stoppedAt>=job.startedAt && job.stoppedAt<=Date.now(),409,"当前没有符合恢复条件的单页作业。");
  const ref=backgroundRef("batch_activity",uid,batchId,"review",job.activityId||job.requestId||batchId);
  const event=store.one("SELECT e.at FROM activity_events e JOIN activity_sources s USING(ref) JOIN activity_batch_experience x USING(ref) "+
    "WHERE e.ref=? AND s.uid=? AND s.bid=? AND e.action='batch_homework' AND e.status='failed' "+
    "AND e.value='failed' AND e.reason='invalid_output' AND e.at>=? AND x.started=?",ref,uid,batchId,job.stoppedAt,job.startedAt);
  check(event,409,"暂停记录与本次核对不一致，请重新检查。");
  check(store.one("SELECT 1 FROM study_batch_pictures r JOIN pictures p ON p.uid=r.uid AND p.id=r.pid "+
    "WHERE r.uid=? AND r.bid=? AND r.pid=? AND length(p.jpeg)>0",uid,batchId,batch.pages[0].pictureId),
    409,"找不到这份作业的原图。");
  const now=Date.now(), inspected=reviewToken===null?now:Number(reviewToken.split(".")[0]);
  const token=inspected+"."+sha(JSON.stringify([uid,batchId,revision,ref,event.at,inspected,sha(row.body)]));
  const stoppedAt=job.stoppedAt;
  if (reviewToken===null) return {resumed:false,stoppedAt,reviewToken:token};
  check(reviewToken===token && inspected<=now && now-inspected<600000,409,"核对已过期或作业有变化，请重新检查。");
  check(!Object.hasOwn(batch._receipts,data.id),409,"此操作编号已用于学生提交。");
  let result;
  try {
    result=new Batches(store).action(uid,batchId,{action:"retry",requestId:data.id});
  } catch (error) {
    if (error instanceof HttpError) check(false,error.status,error.message);
    throw error;
  }
  check(result.status==="queued" && store.one("SELECT 1 FROM activity_events WHERE ref=? AND status='pending' AND value='queued'",ref),
    409,"未能确认重新排队，本次恢复已撤销。");
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES(?,?)",once,data.id);
  return {resumed:true,stoppedAt,queuedAt:result.progress.resumedAt??result.progress.startedAt};
}

function summary(row) {
  const version = createHash("sha256").update(JSON.stringify([row.id, row.username, row.enabled, row.mutation])).update(Buffer.from(row.salt)).digest("hex");
  return {uid:row.id, username:row.username, enabled:!!row.enabled, revision:version};
}

function credential(value, bytes) {
  check(typeof value === "string" && value.length === 4 * Math.ceil(bytes / 3), 400, "口令验证值格式无效。");
  const raw = Buffer.from(value, "base64");
  check(raw.length === bytes && raw.toString("base64") === value, 400, "口令验证值格式无效。");
  return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
}

function selected(data) {
  check(Array.isArray(data.records) && data.records.length >= 1 && data.records.length <= 128 &&
    data.records.every(identifier), 400, "请提供本次需要核对的精确题号。");
  return [...new Set(data.records)].sort();
}

function question(store, uid, id) {
  const item = store.get(uid, id);
  check(item, 404, "指定账号下找不到某道题。");
  const labels = item.classification ?? {};
  check(typeof labels === "object" && !Array.isArray(labels), 409, "已有课程标签格式异常。");
  return {item, labels};
}

function setStage(store, data, ids) {
  const {uid, stage, expectedStages} = data;
  check(policy.labels.stages.includes(stage) && expectedStages && typeof expectedStages === "object" &&
    !Array.isArray(expectedStages) && Object.keys(expectedStages).length === ids.length &&
    ids.every(id => Object.hasOwn(expectedStages, id)), 400, "请为每道题提供当前学段和要确认的新学段。");
  // Each record may hold a large conversation. Load one at a time within the
  // RPC's shared transaction; a later mismatch rolls the entire selection back.
  let updated = 0;
  for (const id of ids) {
    const {item, labels} = question(store, uid, id);
    check((labels.stage ?? null) === expectedStages[id], 409, "题目学段已变化，请重新核对。");
    store.sql.exec("UPDATE record_intents SET kind='question',due=NULL,failures=0 WHERE uid=? AND rid=? AND eid='' AND kind<>'question'", uid, id);
    store.sql.exec("DELETE FROM record_intents WHERE uid=? AND rid=? AND eid<>'' AND kind='pending'", uid, id);
    if (!labels.subject) store.sql.exec("INSERT OR IGNORE INTO classification_jobs(uid,rid,due) VALUES(?,?,0)", uid, id);
    const grade = policy.labels.grades[stage].includes(labels.grade) ? labels.grade : "";
    if (labels.stage === stage && labels.grade === grade && labels.stageBasis === "confirmed") continue;
    item.classification = confirmedLabels(labels, stage);
    store.updateBody(uid, item);
    updated++;
  }
  return {uid, username:data.username, stage, records:ids, updated};
}

// The operator pins two reviewed hashes. The server derives the only permissible
// new value itself and updates just the OCR field on the full stored conversation.
function cleanPhotoQuestion(store, data) {
  const {uid, username, recordId, beforeSha256, afterSha256, dryRun} = data;
  const item = store.get(uid, recordId);
  check(item?.id === recordId && store.kind(uid, recordId) === "question" &&
    !item.batchSource && !item.sourceConversationId && !item.sourceEventId &&
    typeof item.recognizedQuestion === "string", 409, "请选择此账号已收录的独立拍照题。");
  const pictures = pictureIds(item);
  check(pictures.length && pictures.every(pid => store.one("SELECT 1 FROM record_pictures rp JOIN pictures p " +
    "ON p.uid=rp.uid AND p.id=rp.pid WHERE rp.uid=? AND rp.rid=? AND rp.pid=?", uid, recordId, pid)),
    409, "该题缺少已关联的原图，请重新核对。");
  if (store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_jobs'")) {
    check(!store.one("SELECT 1 FROM learning_jobs WHERE uid=? AND (rid=? OR source_rid=?) " +
      "AND state IN ('queued','running') LIMIT 1", uid, recordId, recordId), 409, "该题有进行中的请求，请稍后核对。");
  }
  check(sha(item.recognizedQuestion) === beforeSha256, 409, "当前识别题干与已核对版本不符。");
  const cleaned = questionBody(item.recognizedQuestion);
  check(cleaned.trim() && sha(cleaned) === afterSha256, 409, "清理后的题干与已核对版本不符。");
  if (!dryRun) {
    item.recognizedQuestion = cleaned;
    store.updateBody(uid, item);
  }
  return {uid, username, dryRun, checked:1, updated:dryRun ? 0 : 1};
}

// The RPC authenticates the admin-only signing scope, checks the maintenance
// window and runs this function together with its replay nonce in one transaction.
export function administrate(store, data) {
  const command = data.command;
  check(typeof command === "string" && Object.hasOwn(fields, command) &&
    Object.keys(data).every(k => baseFields.includes(k) || fields[command].includes(k)), 400, "账号管理命令或字段无效。");
  if (command === "operation-report") {
    check(["current", "previous"].includes(data.period), 400, "请选择最近七天或此前七天。");
    return operationReport(store, data.period);
  }
  const selectAccount = "SELECT id,username,enabled,salt," +
    "(SELECT value FROM huihui_store_meta WHERE name='admin-revision:'||accounts.id) AS mutation FROM accounts";
  if (command === "list") return {accounts:[...store.sql.exec(selectAccount + " ORDER BY lookup")].map(summary)};
  const {uid, username} = data;
  check(identifier(uid) && typeof username === "string" && username === strip(username.normalize("NFKC")) &&
    !!accountName(username), 400, "请提供准确的账号编号与账号名。");
  const account = () => {
    const row = store.one(selectAccount + " WHERE id=? AND username=?", uid, username);
    check(row, 404, "账号编号和预期名称不匹配。");
    return summary(row);
  };
  if (command === "inspect") return account();
  const records = ["stages", "set-stage"].includes(command) ? selected(data) : null;
  if (command === "stages") {
    const info = account();
    return {...info, stages:Object.fromEntries(records.map(id => [id, question(store, uid, id).labels.stage ?? null]))};
  }
  // Precondition revisions can change after a successful request loses its
  // response. The intent (including password verifier and the exact IDs) cannot.
  const intent = [command, uid, username, records, data.stage ?? null, data.lookup ?? null, data.salt ?? null, data.verifier ?? null];
  if (command==="resume-batch-review") {
    check(typeof data.batchId==="string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(data.batchId) &&
      (data.reviewToken===null || (typeof data.reviewToken==="string" && /^[1-9]\d{12}\.[0-9a-f]{64}$/.test(data.reviewToken))),
      400,"请提供作业编号和只读核对回执。");
    intent.push(data.batchId,data.revision,data.reviewToken);
    if (data.reviewToken===null) {
      const current=account();
      check(current.enabled && current.revision===data.revision,409,"账号已停用或发生变化。");
      return recoverBatchReview(store,data);
    }
  }
  if (command==="resume-batch-action") {
    const uuid=id=>typeof id==="string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
    check(uuid(data.batchId) && (data.holdId===null || uuid(data.holdId)),400,"请提供这份材料和暂挂操作的编号。");
    intent.push(data.batchId,data.holdId);
    if (data.holdId===null) {
      check(account().revision===data.revision,409,"账号已发生变化，请核对。");
      return recoverBatchAction(store,data);
    }
  }
  const repair=command==="repair-batch-questions" ? repairPlan(data) : null;
  if (repair) {
    intent.push(repair);
    if (data.dryRun) {
      check(data.revision===account().revision,409,"该账号已发生变化，请核对身份和账号状态。");
      return repairQuestions(store,data,repair);
    }
  }
  if (command === "clean-photo-question") {
    const {recordId, beforeSha256, afterSha256} = data;
    const digest = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
    check(identifier(recordId) && typeof data.dryRun === "boolean" && digest(beforeSha256) &&
      digest(afterSha256) && beforeSha256 !== afterSha256, 400, "请核对题目编号及清理前后的 SHA-256。");
    intent.push(recordId, beforeSha256, afterSha256);
    if (data.dryRun) {
      check(data.revision === account().revision, 409, "该账号已发生变化，请重新核对。");
      return cleanPhotoQuestion(store, data);
    }
  }
  const fingerprint = sha(JSON.stringify(intent)), key = "admin-operation:" + data.id;
  const prior = store.one("SELECT value FROM huihui_store_meta WHERE name=?", key);
  if (prior) {
    const receipt = JSON.parse(prior.value);
    check(receipt.fingerprint === fingerprint, 409, "此操作编号已用于不同的管理变更。");
    return receipt.result;
  }
  let result;
  if (command === "add") {
    check(uid === data.id && data.lookup === accountName(username), 400, "新增账号的编号或查找名称不一致。");
    check(!store.one("SELECT 1 AS ok FROM accounts WHERE id=? OR lookup=?", uid, data.lookup), 409, "该账号已经存在。");
    store.sql.exec("INSERT INTO accounts(id,username,lookup,salt,digest) VALUES(?,?,?,?,?)",
      uid, username, data.lookup, credential(data.salt, 16), credential(data.verifier, 32));
    result = account();
  } else {
    const current = account();
    check(data.revision === current.revision, 409, "该账号已发生变化，请核对身份和账号状态。");
    if (command==="resume-batch-review") {
      check(current.enabled,409,"此账号已停用。");
      result=recoverBatchReview(store,data);
    } else if (command==="resume-batch-action") {
      check(current.enabled,409,"此账号已停用。");
      result=recoverBatchAction(store,data);
    } else if (command === "clean-photo-question") result = cleanPhotoQuestion(store, data);
    else if (repair) result=repairQuestions(store,data,repair);
    else if (command === "set-stage") result = setStage(store, data, records);
    else {
      if (command === "passwd") store.sql.exec("UPDATE accounts SET salt=?,digest=? WHERE id=?", credential(data.salt, 16), credential(data.verifier, 32), uid);
      if (command === "disable" || command === "enable") store.sql.exec("UPDATE accounts SET enabled=? WHERE id=?", Number(command === "enable"), uid);
      let revoked = 0;
      if (command !== "enable") {
        revoked = store.one("SELECT count(*) AS n FROM sessions WHERE uid=?", uid).n;
        store.sql.exec("DELETE FROM sessions WHERE uid=?", uid);
      }
      store.sql.exec("INSERT OR REPLACE INTO huihui_store_meta(name,value) VALUES(?,?)", "admin-revision:" + uid, data.id);
      result = {...account(), revoked};
    }
  }
  // Retain the operator result, never the verifier, salt, password or signed request.
  store.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES(?,?)", key, JSON.stringify({fingerprint, result}));
  return result;
}
