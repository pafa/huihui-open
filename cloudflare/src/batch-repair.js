import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { pictureIds } from "./notebook.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const sha = value => createHash("sha256").update(value).digest("hex");
const keys = (row,allowed) => row && typeof row==="object" && !Array.isArray(row) &&
  Object.keys(row).length===allowed.length && allowed.every(k=>Object.hasOwn(row,k));
const id = value => typeof value==="string" && uuid.test(value);
const hash = value => typeof value==="string" && digest.test(value);
const pageNumber = n => Number.isInteger(n) && n>=1 && n<=12;
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
function requireState(ok,status,message) {
  if (!ok) throw Object.assign(new Error(message),{status,transferError:true});
}

// Normalize field order so a retry represents the same signed operation even
// after the operator reopens the JSON file in another tool.
export function repairPlan({batchId,items,dryRun}) {
  requireState(id(batchId) && typeof dryRun==="boolean" && Array.isArray(items) && items.length>0 && items.length<=96,
    400,"请提供一份材料内的明确修复清单。");
  const records=new Set(), findings=new Set();
  const result=items.map(row=>{
    requireState(keys(row,["itemId","recordId","number","page","expectedItemSha256","expectedRecordSha256","question","sourcePages"]),
      400,"题干修复清单字段无效。");
    const {itemId,recordId,number,page,expectedItemSha256,expectedRecordSha256,question,sourcePages}=row;
    requireState(id(itemId) && id(recordId) && !records.has(recordId) && !findings.has(itemId) &&
      typeof number==="string" && number.trim() && number.length<=160 && pageNumber(page) && hash(expectedItemSha256) &&
      hash(expectedRecordSha256) && typeof question==="string" && question.trim() && question.length<=16000 &&
      [...question].length<=8000 && !/[\p{Cs}]/u.test(question),400,"请核对题号、旧题文摘要及新题文。");
    findings.add(itemId);records.add(recordId);
    requireState(Array.isArray(sourcePages) && sourcePages.length>=1 && sourcePages.length<=12,400,"请逐页提供原图证明。");
    const images=sourcePages.map((p,i)=>{
      requireState(keys(p,["page","pictureId","sha256"]) && pageNumber(p.page) && id(p.pictureId) && hash(p.sha256) &&
        (!i || p.page>sourcePages[i-1].page),400,"原图证明须按页码排列且不能重复。");
      return {page:p.page,pictureId:p.pictureId,sha256:p.sha256};
    });
    requireState(images.some(p=>p.page===page),400,"原图证明缺少题干起始页。");
    return {itemId,recordId,number,page,expectedItemSha256,expectedRecordSha256,question,sourcePages:images};
  });
  return {batchId,items:result.sort((a,b)=>a.itemId.localeCompare(b.itemId))};
}

// Called inside the signed admin RPC's SQLite transaction. No subject text,
// photos or original text digests go into receipts or student-facing responses.
export function repairQuestions(store,{uid,username,dryRun},{batchId,items}) {
  const saved=store.one("SELECT body FROM study_batches WHERE uid=? AND id=?",uid,batchId);
  requireState(saved,404,"该账号下找不到指定批次。");
  const batch=JSON.parse(saved.body), verified=new Map();
  requireState(batch.id===batchId && batch.status==="ready" && !batch._job,409,"这份材料尚未完成批改或正在复核。");
  const hasJobs=store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_jobs'");
  const mismatch="现有错题、批注或原图关联与计划不符，请重新核对。";
  for (const plan of items) {
    const {recordId,itemId,number,page,question,sourcePages}=plan;
    const matching=batch.items.filter(item=>item.id===itemId || item.recordId===recordId);
    const item=matching[0], record=store.get(uid,recordId), source=record?.batchSource;
    requireState(matching.length===1 && item.id===itemId && item.recordId===recordId && item.status==="wrong" &&
      item.page===page && item.number===number && record?.id===recordId && store.kind(uid,recordId)==="question" &&
      source?.id===batchId && source.itemId===itemId && source.number===number && source.page===page &&
      source.kind===batch.kind,409,mismatch);
    requireState(!hasJobs || !store.one("SELECT 1 FROM learning_jobs WHERE uid=? AND (rid=? OR source_rid=?) "+
      "AND state IN ('queued','running') LIMIT 1",uid,recordId,recordId),409,"该题有正在处理的学习请求，请稍后重试。");
    requireState(typeof item.question==="string" && sha(item.question)===plan.expectedItemSha256 &&
      typeof record.question==="string" && sha(record.question)===plan.expectedRecordSha256,409,"已有题干摘要已变化，请重新核对。");
    for (const proof of sourcePages) {
      requireState(batch.pages[proof.page-1]?.pictureId===proof.pictureId,409,mismatch);
      if (!verified.has(proof.pictureId)) {
        const link=store.one("SELECT 1 FROM study_batch_pictures WHERE uid=? AND bid=? AND pid=?",uid,batchId,proof.pictureId);
        const photo=link && store.picture(uid,proof.pictureId);
        requireState(photo,409,mismatch);
        verified.set(proof.pictureId,sha(photo));
      }
      requireState(verified.get(proof.pictureId)===proof.sha256,409,"原图摘要与计划不符，请重新核对。");
    }
    const pictureId=batch.pages[page-1].pictureId, pages=sourcePages.map(p=>p.page);
    requireState((!Object.hasOwn(source,"pictureId") || source.pictureId===pictureId) &&
      (!Object.hasOwn(item,"sourcePages") || same(item.sourcePages,pages)) &&
      (!Object.hasOwn(source,"sourcePages") || same(source.sourcePages,pages)) &&
      pictureIds(record).includes(pictureId) &&
      store.one("SELECT 1 FROM record_pictures WHERE uid=? AND rid=? AND pid=?",uid,recordId,pictureId),409,mismatch);
    item.question=record.question=question;
    item.sourcePages=source.sourcePages=pages;
    source.pictureId=pictureId;
    delete item.transcriptionStatus;delete source.transcriptionStatus;
    if (!dryRun) store.updateBody(uid,record);
  }
  const body=JSON.stringify(batch);
  requireState(Buffer.byteLength(body)<=750000,413,"修复后的批注超过该批次的容量。");
  if (!dryRun) store.sql.exec("UPDATE study_batches SET body=? WHERE uid=? AND id=?",body,uid,batchId);
  return {uid,username,batchId,checked:items.length,updated:dryRun?0:items.length,dryRun};
}
