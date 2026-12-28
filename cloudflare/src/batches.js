// Private exam and homework packets. The shared SQLite rows can be restored by the Mac runtime.
import {ActivityStore} from "./activity-store.js";
import {backgroundRef,recordAttemptTiming} from "./operation-metrics.js";
import { HttpError } from "./http.js";
import { batchPolicy } from "./batch-policy.js";
import pageReview from "../../batch_review_pages.json" with {type:"json"};
import {reviewGroups,pageCheckFailure,readPagePlan,previousPagePlan,matchingPagePlan,itemKey as identity} from "./batch-plan.js";
import {verifyArithmetic} from "./batch-arithmetic.js";
import { questionBody } from "../../web/question-body.js";
import { modelOutput } from "./learning-model.js";
import { ModelAttempt, errorCategory, validationLabels } from "./model-diagnostics.js";
import { batchItemStream } from "./batch-stream.js";
import { pictureIds } from "./notebook.js";

const groupedSchema={...batchPolicy.schema,properties:{...batchPolicy.schema.properties,pageChecks:pageReview.schema},
  required:[...batchPolicy.schema.required,"pageChecks"]};
const firstItemSchema={...batchPolicy.schema,properties:{...batchPolicy.schema.properties,pagePlan:pageReview.firstItemSchema},
  required:[...batchPolicy.schema.required,"pagePlan"]};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validId = value => typeof value==="string" && uuid.test(value);
const PAGE_LIMIT = 12;
const GROUP = 4;
// Delays between attempts, persisted per review section or single-item action.
const RETRY_DELAYS = [3000,15000,60000,180000,600000];
const ATTEMPT_LIMIT = RETRY_DELAYS.length+1;
const SINGLE_ACTION_DELAYS=[...RETRY_DELAYS,1800000,3600000,7200000];
const singleAction=job=>["confirm","correct","recheck"].includes(job?.action);
const MAX_RETRY_AFTER = 3600000;
const PENDING = `FROM study_batches b JOIN accounts a ON a.id=b.uid AND a.enabled=1
  WHERE json_extract(b.body,'$.status') IN ('queued','processing')`;
const DUE = "COALESCE(json_extract(b.body,'$._job.due'),0)";
const QUEUE_ORDER = "MAX("+DUE+",COALESCE(json_extract(b.body,'$._job.queuedAt'),json_extract(b.body,'$.created'),0)),b.rowid";
const demand = (ok, message, status=400) => { if (!ok) throw new HttpError(status,message); };
// JS strings count a mathematical character outside the BMP as two UTF-16 units.
const tooLong = (text,max) => text.length>max && (text.length>max*2 || [...text].length>max);
const equalInput = (a,b) => a===b || (a && b && typeof a==="object" && typeof b==="object" &&
  Object.keys(a).length===Object.keys(b).length && Object.keys(a).every(k=>Object.hasOwn(b,k)&&equalInput(a[k],b[k])));
const clean = obj => Object.fromEntries(Object.entries(obj).filter(([k])=>!k.startsWith("_")));
const assessed = item => ["correct","wrong","suggestion"].includes(item.status);
const fields = (obj,allowed) => demand(Object.keys(obj).every(k=>allowed.includes(k)),"提交字段无效。");
function pages(input) {
  demand(Array.isArray(input) && input.length && input.length<=PAGE_LIMIT,"一次最多可提交 12 页。");
  const ids=new Set();
  return input.map(p=>{
    demand(p && typeof p==='object' && Object.keys(p).length===1 && validId(p.pictureId) && !ids.has(p.pictureId),"页图无效或重复。");
    ids.add(p.pictureId);
    return {pictureId:p.pictureId};
  });
}
const counts = b => ({
  pageCount:b.pages.length, wrongCount:b.items.filter(x=>x.status==="wrong").length,
  uncertainCount:b.items.filter(x=>x.status==="uncertain").length
});
function activityCounts(b,job) {
  const result={pages:b.pages.length,items:0,correct:0,wrong:0,uncertain:0,suggestion:0,dismissed:0,corrected:0,confirmed:0};
  // A partially reviewed group has not been published to the student yet.
  if (job.action==="review" && b.status!=="ready") return result;
  for (const item of b.items) {
    if (["correct","wrong","uncertain","suggestion","dismissed"].includes(item.status)) result[item.status]++;
    if (item.corrected===true) result.corrected++;
    if (item.confirmed===true) result.confirmed++;
    result.items++;
  }
  return result;
}
function reviewClock(job) {
  return {startedAt:job.startedAt,...(job.queuedAt>job.startedAt && {resumedAt:job.queuedAt}),firstReviewedAt:job.firstReviewedAt??null};
}
function progress(status,pageCount,job,target,kind,queuePosition) {
  if (!job || !["queued","processing","failed"].includes(status)) return null;
  const retrying=status!=="failed" && job.attempts>(status==="processing" ? 1 : 0);
  if (job.action==="review") {
    const fromPage=(job.cursor || 0)+1;
    return {action:job.action,fromPage,toPage:Math.min(pageCount,fromPage+GROUP-1),retrying,...job.groupProgress,
      ...(queuePosition && {queuePosition}),...(kind==="homework" && {verifiedItems:job.verifiedItems||[]}),
      ...(job.readCount && {readCount:job.readCount}),
      reviewedCount:job.reviewedCount,...reviewClock(job),
      ...(status==="failed" && {stoppedAt:job.stoppedAt??null})};
  }
  if (!target || !singleAction(job)) return null;
  return {action:job.action,fromPage:target.page,toPage:target.page,itemNumber:target.number,retrying,...(queuePosition && {queuePosition})};
}
function replacePreview(job,pages,items) {
  const remaining=(job.verifiedItems||[]).filter(item=>!pages.includes(item.page) || (!item.provisional && job.firstItem && identity(job.firstItem)===identity(item)));
  job.verifiedItems=[...remaining,...items].sort((a,b)=>a.page-b.page).slice(0,96);
  job.reviewedCount=job.verifiedItems.filter(assessed).length;
}
function clearAnswer(row) {
  const answer=row.studentAnswer;
  return Boolean(answer) && !/^(?:未作答|空白|未见作答|无作答|无答案|看不清|无法辨认|【待核对】)[。.!！]?$/u.test(answer);
}
function needsFullPacket(row,pages,indexed) {
  return row.status==="uncertain" || !clearAnswer(row) || row.transcriptionStatus==="image_only" ||
    !row.sourcePages || !indexed.has(identity(row)) || ![...row.sourcePages,row.inkPage].every(p=>pages.includes(p));
}
function validFirst(row) {
  return row && clearAnswer(row) && ["correct","wrong"].includes(row.status) && row.transcriptionStatus!=="image_only" &&
    Array.isArray(row.sourcePages) && row.sourcePages.includes(row.page);
}
function acceptFirst(batch,row) {
  const job=batch._job;
  if (job.firstItem) {
    const prior=batch.items.find(item=>identity(item)===identity(job.firstItem));
    if (!prior || !equalInput(row,cleanFirst(prior))) throw invalidResult();
    return;
  }
  batch.items.push({id:crypto.randomUUID(),...row});
  const {page,number,status}=row;
  replacePreview(job,batch.pages.map((_,i)=>i+1),[{page,number,status}]);
  job.firstItem={page,number};
  job.committedCount=1;
  job.firstReviewedAt??=Date.now();
}
function cleanFirst({id,...row}) { return row; }
function remainingGroups(batch,plan=null) {
  batch._job.groups=reviewGroups(batch.pages.length,{pagePlan:plan});
  refreshGroups(batch);
}
function withdrawPreview(batch,group) {
  const job=batch._job;
  if (batch.kind!=="homework" || !job?.verifiedItems) return;
  job.verifiedItems=job.verifiedItems.filter(i=>!i.provisional || (group && !group.targetStartPages.includes(i.page)));
  // Withdraw tentative labels on a retry, without winding back the reading progress.
  job.readCount=Math.max(job.readCount||0,job.reviewedCount||0);
  job.reviewedCount=job.verifiedItems.filter(assessed).length;
  if (group) group.reviewedCount=0;
}
function refreshGroups(batch) {
  const job=batch._job,groups=job.groups;
  const running=groups.filter(g=>g.stage==="running");
  const waiting=groups.filter(g=>g.stage==="waiting");
  const failed=groups.find(g=>g.stage==="failed");
  const next=running[0] || failed || waiting.slice().sort((a,b)=>a.due-b.due || b.weight-a.weight)[0];
  job.groupProgress=next ? {fromPage:next.start,toPage:next.end,activeGroups:running.length,
    retrying:next.stage!=="failed" && next.attempts>(next.stage==="running"?1:0)} : null;
  const due=waiting.map(g=>g.due);
  job.due=due.length ? Math.min(...due) : 0;
  const finished=batch.pages.map((_,i)=>{
    const page=i+1;
    return groups.some(g=>g.stage==="done" && g.targetStartPages.includes(page));
  });
  const first=finished.indexOf(false);
  job.cursor=first===-1?finished.length:first;
  batch.pagesCompleted=finished.filter(Boolean).length;
  job.reviewedCount=Math.min(96,Math.max(job.reviewedCount||0,groups.reduce((n,g)=>n+(g.reviewedCount||0),0)));
  if (running.length) batch.status="processing";
  else if (failed) {
    batch.status="failed";job.stoppedAt??=Date.now();
    Object.assign(batch,failed.failure||failureState());
  } else batch.status="queued";
}
function publicBatch(b,queuePosition) {
  const job=b._job, reviewing=job?.action==="review", visible=reviewing?{...b,items:[]}:b;
  const current=reviewing ? {...job,startedAt:job.startedAt??null,
    reviewedCount:job.reviewedCount??b.items.filter(item=>item.page<=job.cursor && assessed(item)).length} : job;
  const target=job?.itemId && b.items.find(item=>item.id===job.itemId);
  return {...clean(visible),items:visible.items.map(clean),...counts(visible),progress:progress(b.status,b.pages.length,current,target,b.kind,queuePosition)};
}
function newJob(action, params={}) {
  const now=Date.now();
  return {action,attempts:0,due:0,cursor:0,queuedAt:now,...(action==="review" && {planVersion:5,startedAt:now,reviewedCount:0,committedCount:0}),...params};
}
function invalidResult(validation="item_mismatch") {
  return Object.assign(new HttpError(502,"未能完整核对这道题，原图已保留。"),{modelCategory:"invalid_output",validation});
}
function rememberRejection(state,error) {
  state.outputRevision=(state.outputRevision||0)+1;
  state.validation=validationLabels.has(error.validation)?error.validation:"envelope";
}
function resetAttempts(state) {
  // Old paused rows only have the revision counter. Preserve the correction mode across a manual restart.
  if (state.outputRevision && !state.validation) state.validation="envelope";
  Object.assign(state,{attempts:0,due:0,outputRevision:0,forbiddenRetried:false});
}
function retryDelay(error,job) {
  if (error.providerCode==="unsupported_country_region_territory") return null;
  const delays=singleAction(job)?SINGLE_ACTION_DELAYS:RETRY_DELAYS;
  if (job.attempts>delays.length || error.retryAfterMs>(singleAction(job)?86400000:MAX_RETRY_AFTER)) return null;
  const category=error.modelCategory, status=error.providerStatus;
  if (status===403) {
    if (job.forbiddenRetried || category!=="access_denied" || error.retryable!==true) return null;
    job.forbiddenRetried=true;
    return Math.max(delays[job.attempts-1],error.retryAfterMs||0);
  }
  const invalid=category==="invalid_output" && (job.outputRevision||0)<2;
  const temporary=["connection","timeout","rate_limit","rate_or_quota"].includes(category) ||
    [408,409,425].includes(status) || (status>=500 && status<=599);
  if (!invalid && !temporary) return null;
  return Math.max(delays[job.attempts-1],error.retryAfterMs||0);
}
function logActionConflict(uid,batchId,requestId,action,reason) {
  // Fixed reason and action only; submitted text, student IDs and images stay out of logs.
  console.info({message:"huihui.batch_action_state",action,reason,
    batchRef:backgroundRef("batch_action_target",uid,batchId,"",""),ref:backgroundRef("batch_action",uid,batchId,action,requestId)});
}
function failureState(error,review=false) {
  const category=error?.modelCategory;
  if (["authentication","access_denied","not_configured"].includes(category)) {
    return {issue:"service",error:"批改服务需要管理员检查访问权限。原图和已有结果已保留。"};
  }
  if (category==="quota") return {issue:"service",error:"模型服务的可用额度不足。请联系管理员，原图和已有结果已保留。"};
  if (category==="refusal") return {issue:"material",error:"模型无法批改这份材料。原图和已有结果已保留，请核对题面和作答。"};
  if (error?.providerCode==="context_length_exceeded" || (!category && [409,413].includes(error?.status))) {
    return {issue:"material",error:"原图和已有结果已保留。请检查图片是否完整，或分成较小的批次重新上传。"};
  }
  if (category==="request_rejected") return {issue:"service",error:"模型服务未接受本次批改。请联系管理员检查设置，原图和已有结果已保留。"};
  if (review && category==="invalid_output") return {issue:"verification",error:"整份材料未能通过核对，原图和已有结果已保留。"};
  if (category==="invalid_output") return {issue:"temporary",error:"多次核对仍未得到完整结果。原图和已有结果已保留，可稍后继续处理。"};
  return {issue:"temporary",error:"这次核对暂时中断，原图和已有结果已保留，可稍后继续处理。"};
}
function normalized(raw,start,end,pageCount,extraCount=0,review=false,allowExact=false) {
  if (!raw || typeof raw.title!=="string" || !Array.isArray(raw.items) || raw.items.length>96) throw invalidResult("envelope");
  const ids=new Set();
  return raw.items.map(row=>{
    const delegated=review && allowExact && row?.status==="calculate";
    if (!row || (!delegated && !["wrong","correct","uncertain","suggestion"].includes(row.status)) ||
      !Array.isArray(row.box) || !row.box.every(Number.isFinite) ||
      !Number.isInteger(row.page) || row.page<start || row.page>end ||
      !Number.isInteger(row.inkPage) || row.inkPage<1 || row.inkPage>pageCount+extraCount ||
      typeof row.question!=="string" ||
      !["number","studentAnswer","feedback"].every(k=>typeof row[k]==="string" && !tooLong(row[k],8000)) ||
      !row.number.trim() || tooLong(row.number,80) || !row.feedback.trim()) throw invalidResult("item_fields");
    const key=identity(row);
    if (ids.has(key)) throw invalidResult("duplicate_number");
    ids.add(key);
    const {number,studentAnswer,feedback,status,page,inkPage,box}=row;
    const question=tooLong(row.question,8000) ? row.question : questionBody(row.question,number);
    const out={number:number.trim(),question,studentAnswer:studentAnswer.trim(),feedback:feedback.trim(),status,page,inkPage};
    if (review && status==="correct" && !question.trim()) {
      out.question="";out.transcriptionStatus="source_only";
    } else if (!question.trim() || tooLong(question,8000)) {
      out.question=question.trim()?"题面较长，请查看原图。":"题面文字无法辨认，请查看原图。";
      out.transcriptionStatus="image_only";
    }
    // Older model results omit this field. Keep the distinction on historical items.
    if (Object.hasOwn(row,"sourcePages")) {
      const source=row.sourcePages;
      if (!Array.isArray(source) || !source.includes(page) ||
          !source.every(p=>Number.isInteger(p) && p>=1 && p<=pageCount)) throw invalidResult("source_pages");
      out.sourcePages=[...new Set(source)].sort((a,b)=>a-b);
    }
    // Coordinates are optional annotations. Never fabricate a replacement or clamp onto a different answer.
    if (box.length===4 && box.every(v=>v>=0 && v<=1) &&
        box[2]>0 && box[3]>0 && box[0]+box[2]<=1.001 && box[1]+box[3]<=1.001) out.box=box;
    const verdict=review && !out.transcriptionStatus ? verifyArithmetic(out) : out;
    if (verdict.status==="calculate") throw invalidResult("calculation");
    return verdict;
  });
}

function updateVerdict(item,row) {
  if (!item.question && row.status!=="correct") {
    if (!row.question?.trim() || row.transcriptionStatus || !row.sourcePages) throw invalidResult();
    item.question=row.question;item.sourcePages=row.sourcePages;delete item.transcriptionStatus;
  }
  for (const field of ["studentAnswer","feedback","status","inkPage"]) item[field]=row[field];
  if (row.box) item.box=row.box;
  else delete item.box;
}

function applyRecheck(item,row,job) {
  const previous={status:item.status,studentAnswer:item.studentAnswer,feedback:item.feedback,inkPage:item.inkPage};
  if (item.box) previous.box=item.box;
  const entry={created:Date.now(),text:job.text||"",...(job.pictureId && {pictureId:job.pictureId}),
    previous,status:row.status,studentAnswer:row.studentAnswer,feedback:row.feedback};
  (item.rechecks ||= []).push(entry);
  // Lack of new evidence does not reverse a definite verdict.
  if (row.status==="uncertain" && item.status!=="uncertain") return;
  updateVerdict(item,row);
}

function currentVerdict(item) {
  return item.rechecks?.length ? {currentStatus:item.status,currentFeedback:item.feedback,currentAnswer:item.studentAnswer} : {};
}
function supplementalEvidence(item,job) {
  // Do not mix later corrections into the evidence for the original answer.
  const evidence=new Map();
  if (job.action==="recheck") {
    if (item.confirmationPictureId) evidence.set(item.confirmationPictureId,"confirmation");
    const prior=item.rechecks?.findLast(entry=>entry.pictureId);
    if (prior) evidence.set(prior.pictureId,"priorRecheck");
  }
  if (job.pictureId) evidence.set(job.pictureId,"current");
  return [...evidence].map(([pictureId,role])=>({pictureId,role}));
}
function targetPages(batch,item,job,extras=supplementalEvidence(item,job)) {
  const count=batch.pages.length;
  const source=item?.sourcePages;
  const reliable=Array.isArray(source) && source.includes(item.page) &&
    [...source,item.inkPage].every(p=>Number.isInteger(p) && p>=1 && p<=count);
  const original=reliable && !job.outputRevision ? [...new Set([...source,item.inkPage])].sort((a,b)=>a-b) :
    batch.pages.map((_,i)=>i+1);
  return [...original,...extras.map((_,i)=>count+i+1)];
}

export class Batches {
  constructor(store) { this.store=store;this.sql=store.sql;this.activity=new ActivityStore(store); }
  get(uid,id) {
    const data=this.store.one("SELECT body FROM study_batches WHERE uid=? AND id=?",uid,id);
    return data ? JSON.parse(data.body) : null;
  }
  require(uid,id) {
    const batch=this.get(uid,id);
    demand(batch,"找不到这份材料。",404);
    return batch;
  }
  queuePositions(uid) {
    const rows=this.sql.exec("SELECT b.id,json_extract(b.body,'$.status') AS status "+PENDING+
      " AND b.uid=? AND (json_extract(b.body,'$.status')='processing' OR "+DUE+"<=?) "+
      "ORDER BY (json_extract(b.body,'$.status')='processing') DESC,"+QUEUE_ORDER,uid,Date.now()).toArray();
    return new Map(rows.flatMap((r,i)=>r.status==="queued"?[[r.id,i+1]]:[]));
  }
  publicResult(uid,b) {
    const result=publicBatch(b,b.status==="queued"?this.queuePositions(uid).get(b.id):undefined);
    const ids=result.items.map(i=>i.recordId).filter(Boolean);
    if (ids.length) {
      const missing=new Set(this.sql.exec("SELECT id FROM removed_records WHERE uid=? AND id IN (SELECT value FROM json_each(?))",
        uid,JSON.stringify(ids)).toArray().map(row=>row.id));
      for (const item of result.items) if (missing.has(item.recordId)) item.recordRemoved=true;
    }
    return result;
  }
  detail(uid,id) { return this.publicResult(uid,this.require(uid,id)); }
  list(uid) {
    const rows=this.sql.exec(`SELECT id,json_extract(body,'$.title') AS title,json_extract(body,'$.kind') AS kind,
      json_extract(body,'$.status') AS status,json_extract(body,'$.issue') AS issue,json_extract(body,'$.created') AS created,
      json_extract(body,'$.reviewTiming') AS timing,
      COALESCE(json_extract(body,'$.pagesCompleted'),0) AS pagesCompleted,json_array_length(body,'$.pages') AS pageCount,
      json_extract(body,'$._job.action') AS action,json_extract(body,'$._job.cursor') AS cursor,
      json_extract(body,'$._job.attempts') AS attempts,json_extract(body,'$._job.groupProgress') AS gp,
      json_extract(body,'$._job.queuedAt') AS queuedAt,json_extract(body,'$._job.startedAt') AS startedAt,json_extract(body,'$._job.firstReviewedAt') AS firstReviewedAt,
      json_extract(body,'$._job.stoppedAt') AS stoppedAt,json_extract(body,'$._job.verifiedItems') AS hints,
      json_extract(body,'$._job.readCount') AS readCount,
      COALESCE(json_extract(body,'$._job.reviewedCount'),CASE WHEN json_extract(body,'$._job.action')='review' THEN
        (SELECT COUNT(*) FROM json_each(body,'$.items') j WHERE json_extract(j.value,'$.page')<=json_extract(body,'$._job.cursor')
         AND json_extract(j.value,'$.status') IN ('correct','wrong','suggestion')) END,0) AS reviewedCount,
      CASE WHEN json_extract(body,'$._job.itemId') IS NOT NULL THEN
        (SELECT json_object('page',json_extract(j.value,'$.page'),'number',json_extract(j.value,'$.number'))
         FROM json_each(body,'$.items') j WHERE json_extract(j.value,'$.id')=json_extract(body,'$._job.itemId') LIMIT 1) END AS target,
      (SELECT COUNT(*) FROM json_each(body,'$.items') j WHERE json_extract(j.value,'$.status')='wrong') AS wrongCount,
      (SELECT COUNT(*) FROM json_each(body,'$.items') j WHERE json_extract(j.value,'$.status')='uncertain') AS uncertainCount
      FROM study_batches WHERE uid=? ORDER BY created DESC,id`,uid).toArray();
    const positions=this.queuePositions(uid);
    return rows.map(({action,cursor,attempts,gp,target,reviewedCount,readCount,queuedAt,startedAt,firstReviewedAt,stoppedAt,hints,timing,issue,...b})=>({
      ...b,...(issue && {issue}),...(action==="review" && {wrongCount:0,uncertainCount:0}),...(timing && {reviewTiming:JSON.parse(timing)}),
      progress:progress(b.status,b.pageCount,{action,cursor,attempts,groupProgress:gp&&JSON.parse(gp),reviewedCount,queuedAt,startedAt,firstReviewedAt,stoppedAt,
        readCount,verifiedItems:hints&&JSON.parse(hints)},target && JSON.parse(target),b.kind,positions.get(b.id))
    }));
  }
  save(uid,b,job=b._job,reason="") {
    // The last parallel group to settle may be healthy. Report the group
    // that actually stopped this review, matching refreshGroups above.
    if (b.status==="failed") reason=b._job?.groups?.find(g=>g.stage==="failed")?.failureReason || reason;
    const body=JSON.stringify(b);
    demand(new TextEncoder().encode(body).length<=750000,"这份材料的批注太长，请分为两次提交。",413);
    const fault=this.store.storage.transactionSync(()=>{
      this.sql.exec("INSERT INTO study_batches(uid,id,body) VALUES(?,?,?) ON CONFLICT(uid,id) DO UPDATE SET body=excluded.body",uid,b.id,body);
      if (!job) return;
      const ref=this.activity.capture({uid,bid:b.id,action:"batch_"+b.kind,value:b.status,batchCounts:activityCounts(b,job),
        ref:backgroundRef("batch_activity",uid,b.id,job.action,job.activityId||job.requestId||b.id),
        status:b.status==="ready" ? "success" : b.status==="failed" ? "failed" : "pending",reason});
      if (ref && job.action==="review") {
        const goal=b.kind==="homework"?"first":"report";
        const ready=b.reviewTiming?.completedAt;
        const first=b._job?.verifiedItems?.some(x=>!x.provisional && ["correct","wrong"].includes(x.status));
        this.activity.reviewCheckpoint(ref,job.startedAt,goal,first?Date.now():ready??null);
      }
      return (b.status==="failed" || reason) && ref;
    });
    if (fault) this.onError?.(fault,reason || "internal");
  }
  link(uid,b,pid) {
    demand(this.store.one("SELECT 1 FROM pictures WHERE uid=? AND id=?",uid,pid),"未找到对应图片，请重新上传。");
    this.sql.exec("INSERT OR IGNORE INTO study_batch_pictures(uid,bid,pid) VALUES(?,?,?)",uid,b.id,pid);
  }
  requireQueueSlot(uid) {
    const busy=this.store.one("SELECT COUNT(*) AS total,COUNT(CASE WHEN b.uid=? THEN 1 END) AS own "+PENDING,uid);
    demand(busy.own<12,"已有 12 份材料等待批改，请在其中一份完成后提交。",429);
    demand(busy.total<96,"批改队列暂时已满，请稍后提交。",429);
  }
  create(uid,id,input) {
    fields(input,["title","pages","kind"]);
    demand(["exam","homework"].includes(input.kind) && typeof input.title==="string" && input.title.length<=160,"材料类型或标题无效。");
    const initial={kind:input.kind,title:input.title.trim(),pages:pages(input.pages)};
    return this.store.storage.transactionSync(()=>{
      const old=this.get(uid,id);
      if (old) {
        demand(equalInput(initial,old._initial),"这次上传的内容已变化，请新建任务。",409);
        return this.publicResult(uid,old);
      }
      this.requireQueueSlot(uid);
      const now=Date.now();
      const date=new Intl.DateTimeFormat("zh-CN",{month:"long",day:"numeric",timeZone:"Asia/Shanghai"}).format(now);
      const b={...initial,id,title:initial.title || date+(initial.kind==="exam"?"考卷":"作业"),created:now,status:"queued",
        pagesCompleted:0,items:[],_initial:initial,_job:newJob("review"),_receipts:{}};
      this.save(uid,b);
      for (const p of b.pages) this.link(uid,b,p.pictureId);
      return this.publicResult(uid,b);
    });
  }
  action(uid,id,input) {
    fields(input,["requestId","action","itemId","text","pictureId","pages"]);
    const {requestId,action,itemId,pictureId}=input;
    demand(validId(requestId),"请重新提交操作。");
    const target=["itemId","text","pictureId"];
    const allowed={append:["pages"],retry:[],dismiss:["itemId"],correct:target,confirm:target,recheck:target};
    demand(typeof action==="string" && Object.hasOwn(allowed,action),"未知的操作。");
    fields(input,["requestId","action",...allowed[action]]);
    if (input.text!==undefined) demand(typeof input.text==="string" && input.text.length<=4000,"说明文字最多 4000 字。");
    if (pictureId!==undefined) demand(validId(pictureId),"附图编号无效。");
    return this.store.storage.transactionSync(()=>{
      const b=this.require(uid,id);
      if (Object.hasOwn(b._receipts,requestId)) {
        if (!equalInput(b._receipts[requestId],input)) {
          logActionConflict(uid,id,requestId,action,"request_id_changed_input");
          throw new HttpError(409,"重复请求的内容已变化。");
        }
        return this.publicResult(uid,b);
      }
      const job=b._job,item=b.items.find(x=>x.id===itemId);
      const sameEvidence=prior=>prior && (input.text?.trim() || "")===(prior.text?.trim() || "") &&
        (pictureId||null)===(prior.pictureId||null);
      const lastEvidence=action==="correct"?item?.corrections?.at(-1):
        action==="recheck"?item?.rechecks?.at(-1):
        action==="confirm" && item?.confirmed?Object.values(b._receipts).findLast(r=>r.action==="confirm" && r.itemId===itemId):null;
      if ((action==="retry" && (b.status!=="failed" || b.issue==="access_hold")) ||
          (action==="confirm" && item && item.status!=="uncertain") ||
          (action==="correct" && item && item.status!=="wrong") ||
          (action==="dismiss" && item?.status==="dismissed") || (!job && sameEvidence(lastEvidence))) {
        logActionConflict(uid,id,requestId,action,"already_updated");
        return {...this.publicResult(uid,b),actionState:"already_updated"};
      }
      if (singleAction(job) && job.action===action && job.itemId===itemId &&
          sameEvidence(job)) {
        logActionConflict(uid,id,requestId,action,"already_received");
        return this.publicResult(uid,b);
      }
      if (["queued","processing"].includes(b.status)) {
        logActionConflict(uid,id,requestId,action,"other_action_running");
        throw new HttpError(429,"这份材料正在核对，已保留提交，稍后自动继续。");
      }
      demand(b.issue!=="access_hold","本次作答已保存，等待服务恢复。",409);
      if(action!=="dismiss") this.requireQueueSlot(uid);
      if (action==="retry") {
        demand(b.status==="failed" && b._job,"当前无需重试。",409);
        b._job.activityId ||= b._job.requestId || b.id;
        resetAttempts(b._job);
        Object.assign(b._job,{queuedAt:Date.now(),requestId});delete b._job.token;delete b._job.stoppedAt;delete b._job.recoveryId;
        if (b._job.firstItem && b._job.groups?.[0]?.firstItem) remainingGroups(b);
        for (const group of b._job.groups||[]) {
          if (group.stage==="failed") {resetAttempts(group);group.stage="waiting";}
        }
        if (b._job.groups) refreshGroups(b);
      } else if (action==="append") {
        const oldCount=b.pages.length,added=pages(input.pages);
        b.pages=pages([...b.pages,...added]);
        for (const p of added) this.link(uid,b,p.pictureId);
        const pageCounts=b.status==="ready" ? b.pages.map((_,i)=>b.items.filter(row=>row.page===i+1).length) : [];
        b._job=newJob("review",{requestId,pageCounts,...(b.status==="ready" && {pagePlan:previousPagePlan(b.items,oldCount,b.pages.length)})});
        delete b.reviewTiming;
        b.pagesCompleted=0;
      } else {
        demand(b.status==="ready","请先完成这份材料的批改。",409);
        demand(item,"找不到该题。",404);
        if (action==="dismiss") {
          demand(item.status!=="dismissed","这条反馈已经撤销。",409);
          if (item.recordId && this.store.get(uid,item.recordId)) this.store.remove(uid,item.recordId);
          item.status="dismissed";delete item.recordId;
        } else {
          demand(action==="correct" ? item.status==="wrong" : action==="confirm" ? item.status==="uncertain" :
            item.status!=="dismissed","题目状态已更新，请刷新。",409);
          const text=input.text?.trim() || "";
          demand(action==="recheck" || text || pictureId,"请写下说明或添加一张图片。");
          if (pictureId) this.link(uid,b,pictureId);
          b._job=newJob(action,{requestId,itemId,text,...(pictureId?{pictureId}:{})});
        }
      }
      if (action!=="dismiss") { b.status="queued";delete b.error;delete b.issue; }
      b._receipts[requestId]=input;
      this.save(uid,b);
      return this.publicResult(uid,b);
    });
  }
  recoverAccess(uid,id,holdId=null) {
    const b=this.require(uid,id),job=b._job;
    demand(b.status==="failed" && b.issue==="access_hold" && singleAction(job) &&
      validId(job.accessHoldId),"没有等待恢复的单题核对。",409);
    const receipt={batchId:id,holdId:job.accessHoldId,action:job.action,resumed:holdId!==null};
    if (holdId===null) return receipt;
    demand(job.accessHoldId===holdId,"恢复编号已变化，请重新核对。",409);
    this.requireQueueSlot(uid);
    Object.assign(job,{attempts:0,due:0,queuedAt:Date.now(),recoveryId:holdId,forbiddenRetried:false});
    delete job.accessHoldId;delete job.stoppedAt;
    b.status="queued";delete b.issue;delete b.error;
    this.save(uid,b,job);
    return receipt;
  }
  nextTime() {
    // schedule() asks only when no pump is running. Any 'processing' row
    // therefore needs a new alarm immediately after a restart or restore.
    return this.store.one("SELECT MIN(CASE json_extract(b.body,'$.status') WHEN 'processing' THEN 0 ELSE "+DUE+" END) AS due "+PENDING).due;
  }
  recoverInterrupted() {
    // Only the singleton alarm runs batch work. On a new dispatch, a live
    // lease left by a prior isolate has no owner; retain its attempt budget.
    const live=this.sql.exec("SELECT uid,id FROM study_batches WHERE json_extract(body,'$.status')='processing'").toArray();
    for (const {uid,id} of live) {
      const b=this.require(uid,id);
      if (b._job.groups) {
        if (b._job.firstItem && b._job.groups[0]?.firstItem) remainingGroups(b);
        for (const group of b._job.groups) {
          if (group.stage==="running") {group.stage="waiting";group.due=0;delete group.token;withdrawPreview(b,group);}
        }
        refreshGroups(b);
      } else {
        withdrawPreview(b);delete b._job.token;b.status="queued";b._job.due=0;
      }
      this.save(uid,b,b._job,"worker_restart");
    }
  }
  next() {
    return this.store.one("SELECT b.uid,b.id "+PENDING+" AND "+DUE+"<=? ORDER BY "+
      "(b.uid>COALESCE((SELECT value FROM huihui_store_meta WHERE name='lastBatchAccount'),'')) DESC,b.uid,"+
      QUEUE_ORDER+" LIMIT 1",Date.now());
  }
  syncVerdict(uid,item,record) {
    const rid=item.recordId;
    if (!rid) return;
    // Updating metadata on the archived copy must never restore a student's deletion.
    const archived=!record && this.store.one("SELECT body FROM trashed_records WHERE uid=? AND id=?",uid,rid);
    const saved=record || (archived && JSON.parse(this.store.bodies.text(uid,rid,archived.body)));
    if (saved?.batchSource?.itemId!==item.id) return;
    const source=saved.batchSource;
    Object.assign(source,currentVerdict(item));
    if (item.status!=="wrong") source.excluded=true;
    else delete source.excluded;
    if (item.corrected!==undefined) source.corrected=item.corrected;
    if (record) this.store.updateBody(uid,saved);
    else {
      const body=this.store.bodies.stored(uid,rid,JSON.stringify(saved));
      this.sql.exec("UPDATE trashed_records SET body=? WHERE uid=? AND id=?",body,uid,rid);
      this.store.bodies.sweep(uid,rid);
    }
  }
  collect(uid,b,item) {
    const excluded=item.status!=="wrong";
    if (excluded && !item.recordId) return;
    const rid=item.recordId || crypto.randomUUID();
    const old=item.recordId && this.store.get(uid,rid);
    if (excluded || (item.recordId && !old)) {
      if (excluded) this.sql.exec("DELETE FROM classification_jobs WHERE uid=? AND rid=?",uid,rid);
      return this.syncVerdict(uid,item,old);
    }
    const sourcePhotos=[item.page,...(item.sourcePages||[])].map(page=>b.pages[page-1].pictureId);
    const batchSource={id:b.id,kind:b.kind,title:b.title,number:item.number,page:item.page,itemId:item.id,pictureId:sourcePhotos[0]};
    Object.assign(batchSource,currentVerdict(item));
    if (b._paperHeading) batchSource.paperHeading=b._paperHeading;
    if (item.sourcePages) batchSource.sourcePages=item.sourcePages;
    if (item.transcriptionStatus) batchSource.transcriptionStatus=item.transcriptionStatus;
    if (item.corrected!==undefined) batchSource.corrected=item.corrected;
    const answer=[item.studentAnswer ? "你的作答："+item.studentAnswer : "",item.feedback].filter(Boolean).join("\n\n");
    const reply={answer,steps:[],tip:""};
    const oldIds=old?pictureIds(old):[];
    const evidence=[b.pages[(item.inkPage||item.page)-1].pictureId];
    if (item.confirmationPictureId) evidence.push(item.confirmationPictureId);
    if (item.rechecks?.at(-1)?.pictureId) evidence.push(item.rechecks.at(-1).pictureId);
    const imageIds=[...new Set([...sourcePhotos,...oldIds,...evidence])].slice(0,8);
    if (old) {
      const prior=old.events.find(e=>e.mode==="solve");
      if (!prior) throw new Error("Missing batch solution");
      old.imageIds=imageIds;old.batchSource={...batchSource,...old.batchSource,...currentVerdict(item)};
      delete old.batchSource.excluded;
      if (!item.rechecks?.length) prior.reply=reply;
      this.store.updateBody(uid,old);
      for (const pid of imageIds) this.sql.exec("INSERT OR IGNORE INTO record_pictures(uid,rid,pid) VALUES(?,?,?)",uid,rid,pid);
    } else {
      const created=Date.now();
      this.store.mergeRecord(uid,rid,{id:rid,created,known:false,question:item.question,imageIds,
        batchSource,events:[{id:rid,created,mode:"solve",reply}]});
    }
    this.sql.exec("UPDATE record_intents SET kind='question',due=NULL,failures=0 WHERE uid=? AND rid=? AND eid=''",uid,rid);
    if (!old?.classification) this.sql.exec("INSERT OR IGNORE INTO classification_jobs(uid,rid,due) VALUES(?,?,0)",uid,rid);
    item.recordId=rid;
  }
  apply(uid,b,raw,group=null) {
    const job=b._job, targeted=job.action!=="review";
    const start=targeted?1:(group?.start??(job.cursor||0)+1);
    const end=targeted?b.pages.length:(group?.end??Math.min(start+GROUP-1,b.pages.length));
    const selected=targeted && b.items.find(x=>x.id===job.itemId);
    const extras=selected ? supplementalEvidence(selected,job) : [];
    const results=normalized(raw,start,end,b.pages.length,extras.length,!targeted,!((group||job).outputRevision || (group||job).validation));
    if (group?.firstItem) {
      if (results.length>1 || results.some(row=>!validFirst(row)) || (job.firstItem && !results.length)) throw invalidResult("first_item");
      const seed=results[0];
      if (seed) acceptFirst(b,seed);
      else withdrawPreview(b,group);
      if (!b._initial.title && raw.title.trim()) job.stagedTitle=raw.title.trim().slice(0,160);
      remainingGroups(b,readPagePlan(raw.pagePlan,b.pages.length,seed));
      return;
    }
    const completed=job.firstItem && identity(job.firstItem);
    if (group) {
      const returned=new Set(results.map(identity));
      if (returned.has(completed)) throw invalidResult("duplicate_number");
      if (group.expected?.some(row=>identity(row)!==completed && !returned.has(identity(row)))) {
        throw Object.assign(invalidResult("inventory"),{inventoryDisagreement:true});
      }
      if (group.pages.length<b.pages.length) {
        const indexed=new Set(group.expected?.map(identity));
        if (results.some(row=>needsFullPacket(row,group.pages,indexed))) throw invalidResult("evidence");
      }
    }
    const owned=group?.targetStartPages || (!targeted && job.planVersion>=5 && b.pages.length===1 ? [1] : null);
    if (owned) {
      const reason=pageCheckFailure(raw.pageChecks,results,owned,job.firstItem);
      if (reason) throw invalidResult(reason);
    }
    if (!targeted && job.planVersion>=2) {
      const seen=new Set(results.map(identity));
      if (b.items.some(item=>item.page>=start && item.page<=end && (!group?.targetStartPages || group.targetStartPages.includes(item.page)) &&
          identity(item)!==completed && !seen.has(identity(item)))) throw invalidResult("inventory");
    }
    if (targeted) {
      if (results.length!==1) throw invalidResult();
      const item=selected;
      const row=results[0];
      const sent=targetPages(b,item,job,extras);
      if (identity(item)!==identity(row) || ![row.page,row.inkPage,...(row.sourcePages||[])].every(p=>sent.includes(p))) throw invalidResult();
      if (job.action==="confirm" || job.action==="recheck") {
        if (row.inkPage>b.pages.length) { row.inkPage=item.inkPage||item.page;delete row.box; }
        if (!row.box && item.box) { row.inkPage=item.inkPage||item.page;row.box=item.box; }
        if (job.action==="recheck") applyRecheck(item,row,job);
        else {
          if (job.pictureId) item.confirmationPictureId=job.pictureId;
          updateVerdict(item,row);item.confirmed=true;
        }
        this.collect(uid,b,item);
      } else {
        const corrected=row.status==="correct";
        const correction={created:Date.now(),text:job.text||"",...(job.pictureId?{pictureId:job.pictureId}:{}),feedback:row.feedback,corrected};
        (item.corrections ||= []).push(correction);
        Object.assign(item,{corrected,correctionFeedback:row.feedback});
        if (item.recordId) this.syncVerdict(uid,item,this.store.get(uid,item.recordId));
      }
    } else {
      if ((group ? group.pages.includes(1) : start===1) && !b._initial.title && raw.title.trim() &&
          (!group || job.titleGroup==null || job.groups.indexOf(group)<job.titleGroup)) {
        job.stagedTitle=raw.title.trim().slice(0,160);
        if (group) job.titleGroup=job.groups.indexOf(group);
      }
      job.committedCount+=results.filter(assessed).length;
      job.reviewedCount=Math.max(job.reviewedCount||0,job.committedCount);
      if (job.committedCount>0) job.firstReviewedAt??=Date.now();
      for (const row of results) {
        const match=b.items.find(x=>identity(x)===identity(row));
        if (match && (match.confirmed || match.corrections?.length || match.rechecks?.length || match.status==="dismissed")) continue;
        if (match) updateVerdict(match,row);
        else b.items.push({id:crypto.randomUUID(),...row});
      }
      demand(b.items.length<=96,"这份卷面的题目过多，请拆分后上传。",413);
      if (b.kind==="homework") {
        const owned=group?.targetStartPages || Array.from({length:end-start+1},(_,i)=>start+i);
        const returned=new Set(results.map(identity));
        const checked=b.items.filter(item=>returned.has(identity(item)) && item.status!=="dismissed");
        replacePreview(job,owned,checked.map(({page,number,status})=>({page,number,status})));
      }
      if (group) {
        group.stage="done";group.reviewedCount=results.filter(assessed).length;delete group.token;
        refreshGroups(b);
        if (!job.groups.every(g=>g.stage==="done")) return;
      } else b.pagesCompleted=end;
      if (!group && end<b.pages.length) {
        Object.assign(job,{cursor:end,due:0,attempts:0,outputRevision:0});delete job.validation;delete job.token;
        b.status="queued";return;
      }
      this.publishReview(uid,b);
      return;
    }
    b.status="ready";delete b.error;delete b.issue;delete b._job;
  }
  publishReview(uid,b) {
    const job=b._job;
    // Publish all wrong records and their final feedback in this transaction.
    if(job.stagedTitle) b.title=b._paperHeading=job.stagedTitle;
    for (const item of b.items) this.collect(uid,b,item);
    // The first verified homework item can be from the middle of a sheet.
    const order=new Map();
    if (job.firstItem) for (const group of job.groups||[]) {
      for (const row of group.expected||[]) order.set(identity(row),order.size);
    }
    b.items.sort((a,b)=>a.page-b.page || (order.get(identity(a))??order.size)-(order.get(identity(b))??order.size));
    b.reviewTiming={...reviewClock(job),completedAt:Date.now()};
    b.pagesCompleted=b.pages.length;
    b.status="ready";delete b.error;delete b.issue;delete b._job;
  }
  async grade(uid,b,job,env,deadline,attempt,group,report,imageReaders=null) {
    const review=job.action==="review",item=b.items.find(x=>x.id===job.itemId);
    const start=group?.start??(job.cursor||0)+1,end=group?.end??Math.min(start+GROUP-1,b.pages.length);
    const extras=review ? [] : supplementalEvidence(item,job);
    const pageNumbers=review ? group?.pages || b.pages.map((_,i)=>i+1) : targetPages(b,item,job,extras);
    attempt.group=group?job.groups.indexOf(group)+1:1;
    attempt.pageCount=pageNumbers.length;
    const ref=backgroundRef("batch_activity",uid,b.id,job.action,job.activityId||job.requestId||b.id);
    attempt.onTiming=snapshot=>recordAttemptTiming(this.store,ref,snapshot);
    const images=imageReaders || pageNumbers.map(page=>this.store.picture(uid,page>b.pages.length ?
      extras[page-b.pages.length-1].pictureId : b.pages[page-1].pictureId));
    demand(images.every(Boolean),"有一页图片缺失，请补传。",409);
    const state=group||job;
    const repair=review && (state.outputRevision || state.validation);
    const material={action:job.action,kind:b.kind,title:b.title,pages:b.pages.length,
      allowExactCalculation:review && !repair};
    if (repair) {
      material.previousCheck=validationLabels.get(state.validation)||"上次结果未通过核对";
      if (state.outputRevision>=2) material.finalAudit="重新从原图按页建立题号清单，再与逐题结果逐一比对。";
    }
    if (review) {
      if (group?.targetStartPages) material.targetStartPages=group.targetStartPages;
      else if (job.planVersion>=5 && b.pages.length===1) Object.assign(material,{targetStartPages:[1],pageNumbers:[1]});
      else material.targetPages=[start,end];
      if (group) material.pageNumbers=pageNumbers;
      if (group?.firstItem) material.reviewPhase="firstItem";
      if (job.firstItem && group?.targetStartPages.includes(job.firstItem.page)) material.completedItem=job.firstItem;
      const known=b.items.filter(row=>row.page>=start && row.page<=end && (!group || group.targetStartPages.includes(row.page)));
      const expected=group?.expected || known;
      const remaining=expected.filter(row=>!job.firstItem || identity(row)!==identity(job.firstItem));
      if (remaining.length) material.knownItems=remaining.map(({number,page})=>({number,page}));
    } else {
      material.pageNumbers=pageNumbers;
      material.selected={number:item.number,page:item.page,sourcePages:item.sourcePages||[item.page],inkPage:item.inkPage||item.page,
        question:item.question,studentAnswer:item.studentAnswer,feedback:item.feedback};
      Object.assign(material,{clarification:job.text||"",hasExtraPicture:!!extras.length});
      if (job.action==="recheck") {
        delete material.selected.feedback;
        material.supplementalPages=extras.map(({role},i)=>({page:b.pages.length+i+1,role}));
      }
    }
    const extra=group?.firstItem ? "\n"+pageReview.firstItemInstructions :material.targetStartPages ?
      "\n"+pageReview.instructions+"\n"+pageReview.auditInstructions
      :review ? "\n根据完整原卷核对题干起始页落在 targetPages 闭区间的全部小问，沿用已见 knownItems 的编号，跨页作答用原卷绝对 inkPage。"
      :"\n只输出 selected 指定的一道题，page 和 number 原样返回。附图依次对应 pageNumbers 中的绝对页号。需要未附页时用原页码标记，不确定则 inkPage 填 0，交由全图复核。"+
        (job.action==="recheck" ? "supplementalPages 中 confirmation 是原手写确认图，priorRecheck 是上次复核补图，current 是本次补图。inkPage 按实际作答所在图的页号填写，sourcePages 只填原卷页码。" :
          "最后一张附图（如有）是本次补充材料，页号是原卷总页数加一。confirm 用澄清后的原作答重新判定；correct 核对本次订正，给出具体反馈。");
    const seen=new Map(),indexed=new Set(group?.expected?.map(identity));
    const preview=review && batchItemStream(rows=>{
      const previous=seen.size;
      let first=null;
      for (const row of rows) {
        try {
          const [valid]=normalized({title:"",items:[row]},start,end,b.pages.length,0,true,material.allowExactCalculation);
          const key=identity(valid);
          if ((job.firstItem && identity(job.firstItem)===key) || (group?.firstItem && (seen.size || !validFirst(valid))) ||
              (group?.pages.length<b.pages.length && needsFullPacket(valid,group.pages,indexed))) continue;
          if (seen.has(key) || seen.size>=96 || (group && !group.targetStartPages.includes(valid.page))) continue;
          const prior=b.items.find(item=>identity(item)===key);
          if (prior?.status==="dismissed") continue;
          const status=prior?.confirmed || prior?.corrections?.length || prior?.rechecks?.length ? prior.status : valid.status;
          seen.set(key,{page:valid.page,number:valid.number,status,provisional:true});
          if (group?.firstItem) first=valid;
        } catch { /* The final envelope decides whether this group can commit. */ }
      }
      if (seen.size>previous) report([...seen.values()],first);
    });
    const recheck=job.action==="recheck" ? "\n"+batchPolicy.recheckInstructions : "";
    const task=job.action==="review" ? backgroundRef("task",uid,b.id,"",null) : ref;
    const metered=this.metrics?.meter(env,task,b.kind+"_"+job.action) || env;
    const answer=await modelOutput(metered,batchPolicy.instructions+extra+recheck+(repair?"\n"+pageReview.retryInstructions:""),material,images,
      {schema:group?.firstItem ? firstItemSchema :material.targetStartPages ? groupedSchema : batchPolicy.schema,effort:"xhigh",deadline,attempt,preview,allowUnphased:review,streamImages:!!imageReaders});
    try {return JSON.parse(answer);} catch {throw invalidResult("envelope");}
  }
  async groupLane(uid,id,env,deadline,source) {
    let first=true;
    while (first || deadline-Date.now()>=120000) {
      first=false;
      const b=this.require(uid,id),job=b._job;
      if (!job?.groups || !["queued","processing"].includes(b.status) || Date.now()>=deadline ||
          job.groups.some(g=>g.stage==="failed") || job.groups.filter(g=>g.stage==="running").length>=2) return;
      const group=job.groups.filter(g=>g.stage==="waiting" && g.due<=Date.now()).sort((a,b)=>b.weight-a.weight)[0];
      if (!group) return;
      const running=job.groups.find(g=>g.stage==="running");
      const usesSource=source && b.pages.length===source.ids.length && b.pages.every((p,i)=>p.pictureId===source.ids[i]);
      if (running && group.pages.length+running.pages.length>12) {
        const sizes=new Map(this.sql.exec("SELECT p.id,length(p.jpeg) AS bytes FROM pictures p JOIN study_batch_pictures r "+
          "ON r.uid=p.uid AND r.pid=p.id WHERE r.uid=? AND r.bid=?",uid,id).toArray().map(p=>[p.id,p.bytes]));
        const size=page=>sizes.get(b.pages[page-1].pictureId)||0;
        // A pull-based upload retains at most its current JPEG. Other transports may retain the whole packet.
        const bytes=usesSource && running.streamImages ?
          Math.max(...group.pages.map(size))+Math.max(...running.pages.map(size)) :
          [...group.pages,...running.pages].reduce((sum,page)=>sum+size(page),0);
        if (bytes>12*1024*1024) return;
      }
      if (group.attempts>=ATTEMPT_LIMIT) {
        group.stage="failed";group.failure=failureState();group.failureReason="internal";
        refreshGroups(b);this.save(uid,b,job,"internal");return;
      }
      const index=job.groups.indexOf(group),token=crypto.randomUUID();
      Object.assign(group,{token,stage:"running",streamImages:!!usesSource,attempts:group.attempts+1,due:Math.min(deadline,Date.now()+830000)+5000});
      refreshGroups(b);this.save(uid,b);
      const attempt=new ModelAttempt({uid,rid:id,eid:"review",stamp:[job.requestId||id,group.firstItem?"first-item":"group",index,group.outputRevision||0],
        generation:token.slice(0,8)},b.kind,"xhigh","review");
      const currentGroup=batch=>batch._job?.groups?.[index];
      const report=(hints,first)=>{
        const count=hints.filter(assessed).length;
        if (b.kind!=="homework" && count<=(group.reviewedCount||0)) return;
        const current=this.require(uid,id),live=currentGroup(current);
        if (live?.token!==token) return;
        if (live.firstItem && first) {
          acceptFirst(current,first);live.reviewedCount=1;
          this.save(uid,current);attempt.visible();return;
        }
        group.reviewedCount=live.reviewedCount=count;
        refreshGroups(current);
        if (b.kind==="homework") replacePreview(current._job,group.targetStartPages,hints);
        if (count) current._job.firstReviewedAt??=Date.now();
        this.checkpoint(uid,id,current._job,live,index);
        if (count || b.kind==="homework") attempt.visible();
      };
      try {
        const raw=await this.grade(uid,b,job,env,group.due-5000,attempt,group,report,usesSource?group.pages.map(p=>source.readers[p-1]):null);
        this.store.storage.transactionSync(()=>{
          const current=this.require(uid,id),live=currentGroup(current);
          if (live?.token!==token) return;
          this.apply(uid,current,raw,live);this.save(uid,current,job);
          this.noteTiming(attempt,current);
        });
        attempt.finish();
        if (group.firstItem) return;
      } catch (error) {
        attempt.finish(error);
        const current=this.require(uid,id),live=currentGroup(current);
        if (live?.token!==token) return;
        const delay=retryDelay(error,live);delete live.token;
        if (live.firstItem && current._job.firstItem && delay!==null) {
          // The verified row survived a lost tail. Only the optional page index is missing.
          if (error.modelCategory==="invalid_output") {
            // A contradictory final envelope invalidates the staged row. Recheck it with the originals.
            current.items=current.items.filter(row=>identity(row)!==identity(current._job.firstItem));
            delete current._job.firstItem;delete current._job.firstReviewedAt;current._job.verifiedItems=[];
            current._job.committedCount=0;current._job.reviewedCount=0;
          }
          remainingGroups(current);
          for (const pending of current._job.groups) pending.due=Date.now()+delay;
          refreshGroups(current);this.save(uid,current,current._job,error.modelCategory||"internal");return;
        }
        withdrawPreview(current,live);
        live.stage=delay===null?"failed":"waiting";
        live.due=delay===null?0:Date.now()+delay;
        if (error.modelCategory==="invalid_output") {
          rememberRejection(live,error);
          // A manifest is a hint. Retry incomplete or uncertain narrowed results with every original.
          if (error.inventoryDisagreement && live.pages.length===current.pages.length && live.outputRevision>=2) {
            // A repeated disagreement on full originals retires the inferred inventory. Stored earlier results
            // and the independent final page-by-page checks remain mandatory.
            delete live.expected;
          }
          live.pages=current.pages.map((_,i)=>i+1);
          if (delay!==null && current._job.groups.length===1 && current.pages.length>1 && !live.expected) {
            current._job.groups=reviewGroups(current.pages.length,{counts:current._job.pageCounts}).map(g=>({
              ...g,due:live.due,outputRevision:live.outputRevision,validation:live.validation
            }));
          }
        }
        if (delay===null) {live.failure=failureState(error,true);live.failureReason=errorCategory(error);}
        refreshGroups(current);this.save(uid,current,current._job,error.modelCategory||"internal");
      }
    }
  }
  checkpoint(uid,id,job,group,index) {
    // Only compact feedback metadata is written. The caller checked its token synchronously against the latest body.
    const fields=["'$._job.reviewedCount',?","'$._job.firstReviewedAt',?"];
    const bindings=[job.reviewedCount,job.firstReviewedAt??null];
    if (job.verifiedItems) {fields.push("'$._job.verifiedItems',json(?)");bindings.push(JSON.stringify(job.verifiedItems));}
    if (group) {fields.push("?,?");bindings.push('$._job.groups['+index+'].reviewedCount',group.reviewedCount);}
    this.sql.exec("UPDATE study_batches SET body=json_set(body,"+fields.join(",")+") WHERE uid=? AND id=?",...bindings,uid,id);
  }
  noteTiming(attempt,b) {
    if (b.status!=="ready" || !b.reviewTiming) return;
    const timing=b.reviewTiming;
    attempt.fields.batchDurationMs=timing.completedAt-timing.startedAt;
    attempt.fields.firstReviewedMs=timing.firstReviewedAt===null?null:timing.firstReviewedAt-timing.startedAt;
  }
  async process(uid,id,env,deadline) {
    const b=this.require(uid,id),job=b._job;
    if (!job || !["queued","processing"].includes(b.status) || job.due>Date.now()) return;
    this.sql.exec("INSERT OR REPLACE INTO huihui_store_meta(name,value) VALUES('lastBatchAccount',?)",uid);
    if (!job.groups && job.action==="review" && job.planVersion>=2 && b.pages.length>1) {
      const freshHomework=job.planVersion>=4 && b.kind==="homework" && !job.requestId && !b.items.length;
      let compact=job.planVersion===3 && b.kind==="homework" && b.pages.length<=4;
      if (freshHomework && b.pages.length<=4) {
        const sizes=this.sql.exec("SELECT length(p.jpeg) AS bytes FROM pictures p JOIN study_batch_pictures r "+
          "ON r.uid=p.uid AND r.pid=p.id WHERE r.uid=? AND r.bid=?",uid,id).toArray();
        compact=sizes.length===b.pages.length && sizes.every(r=>r.bytes>0) &&
          sizes.reduce((sum,r)=>sum+r.bytes,0)<=pageReview.compactMaxBytes;
      }
      const reuse=!compact && job.planVersion>=5 && !job.requestId && !b.items.length
        ? matchingPagePlan(this.store,uid,b,validFirst) : null;
      const firstItem=freshHomework && !compact && !reuse && b.pages.length>=3;
      job.groups=reviewGroups(b.pages.length,{compact:compact||firstItem,counts:job.pageCounts,pagePlan:job.pagePlan||reuse});
      if (firstItem) job.groups[0].firstItem=true;
      refreshGroups(b);this.save(uid,b);
    }
    if (job.groups) {
      if (job.groups.every(g=>g.stage==="done")) {
        this.store.storage.transactionSync(()=>{this.publishReview(uid,b);this.save(uid,b,job);});return;
      }
      // Both streams address the same immutable packet; each callback loads one page only when pulled.
      const ids=b.pages.map(p=>p.pictureId);
      const source=ids.length>=6 ? {ids,readers:ids.map(pid=>()=>{
        const picture=this.store.picture(uid,pid);
        demand(picture,"有一页图片缺失，请补传。",409);
        return picture;
      })} : null;
      if (job.groups[0]?.firstItem) {
        await this.groupLane(uid,id,env,deadline,source);
        const next=this.require(uid,id);
        if (!next._job?.groups || next._job.groups[0].firstItem || next._job.due>Date.now() || Date.now()>=deadline) return;
      }
      await Promise.all([this.groupLane(uid,id,env,deadline,source),this.groupLane(uid,id,env,deadline,source)]);return;
    }
    if (job.attempts>=(singleAction(job)?SINGLE_ACTION_DELAYS.length+1:ATTEMPT_LIMIT)) {
      b.status="failed";Object.assign(b,failureState());delete job.token;job.due=0;job.stoppedAt=Date.now();this.save(uid,b,job,"internal");return;
    }
    const token=crypto.randomUUID();
    const review=job.action==="review";
    if (review) {
      job.startedAt??=Date.now();
      job.committedCount??=b.items.filter(item=>item.page<=job.cursor && assessed(item)).length;
      job.reviewedCount??=job.committedCount;
    }
    b.status="processing";job.token=token;job.attempts++;
    job.due=Math.min(deadline,Date.now()+830000)+5000;this.save(uid,b);
    const start=(job.cursor||0)+1;
    const attempt=new ModelAttempt({uid,rid:id,eid:job.itemId||job.action,stamp:[job.recoveryId||job.requestId||id,start,job.outputRevision||0],
      generation:token.slice(0,8)},b.kind,"xhigh",job.action);
    try {
      const report=hints=>{
        const current=this.require(uid,id),live=current._job;
        if (live?.token!==token) return;
        const count=hints.filter(assessed).length+(live.committedCount||0);
        if (b.kind==="homework") {
          const owned=Array.from({length:Math.min(GROUP,b.pages.length-start+1)},(_,i)=>start+i);
          replacePreview(live,owned,hints);
        } else if (count<=live.reviewedCount) return;
        else live.reviewedCount=count;
        if (count) live.firstReviewedAt??=Date.now();
        this.checkpoint(uid,id,live);
        if (count || b.kind==="homework") attempt.visible();
      };
      const result=await this.grade(uid,b,job,env,job.due-5000,attempt,null,report);
      this.store.storage.transactionSync(()=>{
        const current=this.require(uid,id);
        if (current._job?.token!==token) return;
        this.apply(uid,current,result);
        this.save(uid,current,job);
        if (review) this.noteTiming(attempt,current);
      });
      attempt.finish();
    } catch(error) {
      attempt.finish(error);
      const current=this.require(uid,id);
      if(current._job?.token!==token) return;
      const delay=retryDelay(error,current._job);
      withdrawPreview(current);
      current.status=delay===null?"failed":"queued";
      if (error.modelCategory==="invalid_output") rememberRejection(current._job,error);
      current._job.due=delay===null?0:Date.now()+delay;
      delete current._job.token;
      if (delay===null) {Object.assign(current,failureState(error,review));current._job.stoppedAt=Date.now();}
      const accessHold=!review && error.providerCode==="unsupported_country_region_territory";
      if (accessHold) {
        current.issue="access_hold";
        current.error="作答已保存，服务恢复后会继续核对。";
        current._job.accessHoldId=token;
      }
      this.save(uid,current,job,accessHold?"region_restricted":error.modelCategory || "internal");
    }
  }
}
