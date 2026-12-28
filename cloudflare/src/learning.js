import {configured} from "./compatible.js";
import { HttpError, QueueFull } from "./http.js";
import { Buffer } from "node:buffer";
import { splitBytes } from "./large-body.js";
import { policy } from "./learning-policy.js";
import { assessPractice, generatePractice, modelOutput, reply, reviewPractice, decide } from "./learning-model.js";
import { OperationMetrics, turnRef, backgroundRef, recordAttemptTiming } from "./operation-metrics.js";
import { ActivityStore } from "./activity-store.js";
import { ModelAttempt, logLearningUsage, errorCategory } from "./model-diagnostics.js";
import { REVEAL_MESSAGE as REVEAL } from "./notebook.js";
import { classify, classifyMaterial, classifyPage, pageLabelLimit, pictureIds, pictures, intentEvidence } from "./learning-labels.js";
import { migrationFrozen } from "./migrate.js";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CURSOR = /^([a-f0-9]{16})\.(\d{1,9})$/;
const ACTIVE = "state IN ('queued','running')";
const INTERRUPTED = "模型连接中断，题目已保存。请点重试重新解答。";
const DAY = 86400;
const EXTERNAL_INPUT = "chunked-v1";
const READ_INTENTS = `FROM record_intents t JOIN accounts a ON a.id=t.uid AND a.enabled=1
  JOIN record_intents root ON root.uid=t.uid AND root.rid=t.rid AND root.eid=''
  WHERE (t.kind='pending' OR t.due=-1) AND t.due IS NOT NULL
    AND (t.eid='' OR root.kind='chat' OR (root.kind='pending' AND root.due IS NULL))`;
const READ_LABELS = `FROM classification_jobs j JOIN accounts a ON a.id=j.uid AND a.enabled=1
  JOIN record_intents root ON root.uid=j.uid AND root.rid=j.rid AND root.eid='' AND root.kind='question'`;
const second = () => Math.floor(Date.now() / 1000);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const turnKey = (uid, rid, eid) => [uid, rid, eid].join("/");
const text = (v, label, required = true) => {
  if (typeof v !== "string" || (required && !v.trim()) || (v.isWellFormed && !v.isWellFormed())) throw new HttpError(400, "请填写" + label + "。");
  return v.trim();
};
const answerText = answer => [answer.answer, ...answer.steps, answer.tip].filter(Boolean).join("\n");
const publicReply = answer => ({ answer, steps: [], tip: "" });
const rootTurn = turn => !turn.practiceId && !turn.relatedPractice && (turn.mode === "solve" || turn.mode === "followup");

function addHistory(history, turn) {
  if (typeof turn.message === "string" && turn.message.trim()) history.push({ role: "user", text: turn.message.trim() });
  const prefix = turn.mode === "practice" ? "同类练习：" : "";
  history.push({ role: "assistant", text: (prefix + answerText(turn.reply)).trim() });
}

function savedMaterial(item, event) {
  const history = [];
  for (const turn of item.events) {
    if (turn.id === event.id) break;
    if (turn.reply && !turn.error) addHistory(history, turn);
  }
  const data = { mode: event.mode, question: [item.recognizedQuestion, item.question].filter(Boolean).join("\n").trim() };
  if (["followup", "grade"].includes(event.mode)) data.message = (event.message || "").trim();
  if (event.mode === "grade") data.practice = (item.events.find(turn => turn.id === event.practiceId)?.reply?.answer || "").trim();
  data.history = history;
  return data;
}

function requireRootPractice(event, body = {}) {
  if (event.mode === "practice" && (event.practiceId || event.relatedPractice || body.practiceId || body.relatedPractice)) {
    throw new HttpError(409, "请回到原题，准备下一道同类练习。");
  }
}

function withRecheck(item, history) {
  const source = item.batchSource;
  if (!source?.currentStatus) return history;
  const status = {correct:"原作答正确",wrong:"原作答有误",suggestion:"建议改进",uncertain:"待确认"}[source.currentStatus];
  return [...history,{role:"assistant",text:`此前的判定已经复核，以下为最新记录。${status || "请核对原图"}。原作答：${source.currentAnswer || "未识别"}。反馈：${source.currentFeedback || ""}`}];
}

function practiceInput(item, event) {
  const history = [], previousPracticeQuestions = [];
  let before = true, practiceNumber = 1;
  for (const turn of item.events) {
    if (turn.id === event.id) { before = false; continue; }
    if (turn.mode === "practice") {
      if (before) practiceNumber++;
      const question = turn.reply?.answer?.trim();
      if (!turn.error && question) previousPracticeQuestions.push(question);
    } else if (before && turn.reply && !turn.error && rootTurn(turn)) addHistory(history, turn);
  }
  return { mode: "practice", question: [item.recognizedQuestion, item.question].filter(Boolean).join("\n").trim(),
    history:withRecheck(item, history), previousPracticeQuestions, practiceNumber };
}

function practiceFor(item, event) {
  const id = event.mode === "grade" ? event.practiceId : event.relatedPractice;
  const earlier = item.events.slice(0, item.events.findIndex(turn => turn.id === event.id));
  const practice = earlier.find(turn => turn.id === id && turn.mode === "practice");
  if (!practice?.reply?.answer?.trim() || practice.error) throw new HttpError(409, "这道练习尚未准备好，请回到练习页查看。");
  const photoAnswer = event.mode === "grade" && event.imageIds?.length;
  if (typeof (event.message ?? "") !== "string" || (!event.message?.trim() && !photoAnswer)) {
    throw new HttpError(409, "这次作答或提问尚未保存，请重试。");
  }
  return practice;
}

function activity(event) {
  if (event.mode === "practice") return "practice_generated";
  if (event.mode !== "grade") return event.mode;
  return event.reveal === true && event.message?.trim() === REVEAL ? "solution_viewed" : "practice_submitted";
}

function gradeInput(event, practice) {
  const message = (event.message ?? "").trim();
  return { mode: "grade", action: activity(event) === "solution_viewed" ? "reveal" : "grade",
    practice: practice.reply.answer.trim(), message };
}

function followupInput(item, event) {
  const practice = event.relatedPractice && practiceFor(item, event);
  const events = item.events.filter(turn => turn.id === event.id || (practice
    ? (turn.mode === "grade" && turn.practiceId === practice.id) || (turn.mode === "followup" && turn.relatedPractice === practice.id)
    : rootTurn(turn)));
  return savedMaterial({ ...item, events, ...(practice && { question: practice.reply.answer, recognizedQuestion: "" }) }, event);
}

async function checkInput(body, pids) {
  if (!Object.hasOwn(policy.tasks, body.mode)) throw new HttpError(400, "请选择解题、追问或练习。");
  let submitted = body.images ?? [];
  if (!Array.isArray(submitted)) throw new HttpError(400, "请按顺序提交题图。");
  if (body.image != null && body.image !== "") {
    if (submitted.length) throw new HttpError(400, "请用同一组附件提交全部题图。");
    submitted = [body.image];
  }
  if (pids.length && submitted.length) throw new HttpError(400, "请用同一组附件提交全部题图。");
  if (Math.max(pids.length, submitted.length) > 8) throw new HttpError(400, "一道题最多可添加 8 张图片。");
  if (submitted.length) {
    const { verifyJpeg } = await import("./auth.js");
    for (const image of submitted) await verifyJpeg(image);
  }
  const data = { mode: body.mode, question: text(body.question ?? "", "题目", !pids.length && !submitted.length) };
  if (["followup", "grade"].includes(body.mode)) data.message = text(body.message, "本次作答或提问");
  if (body.mode === "grade") data.practice = text(body.practice, "练习题");
  const history = body.history ?? [];
  if (!Array.isArray(history)) throw new HttpError(400, "对话记录格式有误。");
  data.history = history.map(turn => {
    if (!turn || !["user", "assistant"].includes(turn.role)) throw new HttpError(400, "对话记录格式有误。");
    return { role: turn.role, text: text(turn.text, "对话记录") };
  });
  return { data, submitted };
}

function stepExplanation(store, uid, item, event, data, submitted) {
  const { eventId, quote } = event.stepSource || {};
  if (event.mode !== "followup" || submitted.length || typeof quote !== "string" || !quote.trim() ||
      store.kind(uid, item.id) !== "question" || (data && !same(data, savedMaterial(item, event)))) return false;
  const previous = item.events.slice(0, item.events.findIndex(turn => turn.id === event.id));
  const source = previous.find(turn => turn.id === eventId);
  if (!source?.reply?.answer?.trim() || source.error || !["solve", "followup", "grade"].includes(source.mode) || !answerText(source.reply).includes(quote)) return false;
  const pid = source.practiceId || source.relatedPractice;
  if (pid !== event.relatedPractice || event.practiceId) return false;
  const practice = pid && previous.find(turn => turn.id === pid);
  if (pid && (practice?.mode !== "practice" || practice.error || !practice.reply?.answer?.trim())) return false;
  const context = pid ? "同类练习：" + practice.reply.answer : "原题：" + (item.recognizedQuestion || item.question || "图片题");
  return event.message === "请用更直白的话解释下面这一步。需要时可以举个例子。\n这一步：" + quote + "\n" + context;
}

export class Learning {
  constructor(ctx, env, store, version, batches = null) {
    this.batches = batches;
    this.storage = ctx.storage;
    this.sql = store.sql;
    this.env = env;
    this.store = store;
    this.activity = new ActivityStore(store);
    this.metrics = new OperationMetrics(store, version);
    if (batches) batches.metrics = this.metrics;
    this.waiters = new Map();
    this.pump = null;
    this.wakePump = null;
    this.executing = 0;
    this.alarmWrites = Promise.resolve();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS learning_jobs(
      uid TEXT NOT NULL,rid TEXT NOT NULL,eid TEXT NOT NULL,source_rid TEXT NOT NULL,source_eid TEXT NOT NULL,
      stamp INTEGER NOT NULL,state TEXT NOT NULL,generation TEXT NOT NULL,input TEXT,
      inline_images TEXT,preview TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '',step_high INTEGER NOT NULL,
      usage_action TEXT,accepted_ms INTEGER,
      PRIMARY KEY(uid,rid,eid))`);
    const columns = new Set(this.sql.exec("PRAGMA table_info(learning_jobs)").toArray().map(row => row.name));
    if (!columns.has("usage_action")) this.sql.exec("ALTER TABLE learning_jobs ADD COLUMN usage_action TEXT");
    if (!columns.has("accepted_ms")) this.sql.exec("ALTER TABLE learning_jobs ADD COLUMN accepted_ms INTEGER");
    this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS learning_active_source ON learning_jobs(uid,source_rid,source_eid) WHERE ${ACTIVE}`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS learning_input_parts(
      uid TEXT NOT NULL,rid TEXT NOT NULL,eid TEXT NOT NULL,part INTEGER NOT NULL,bytes BLOB NOT NULL,
      PRIMARY KEY(uid,rid,eid,part),FOREIGN KEY(uid,rid,eid) REFERENCES learning_jobs(uid,rid,eid) ON DELETE CASCADE)`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS learning_rotation(uid TEXT PRIMARY KEY)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS learning_attempts(uid TEXT,rid TEXT,eid TEXT,tries INTEGER,due INTEGER,
      PRIMARY KEY(uid,rid,eid), FOREIGN KEY(uid,rid,eid) REFERENCES learning_jobs(uid,rid,eid) ON DELETE CASCADE)`);
    // A provider-wide error needs one later probe per endpoint, however many students have pending records.
    this.sql.exec("CREATE TABLE IF NOT EXISTS learning_provider_retry(lane TEXT PRIMARY KEY, due INTEGER NOT NULL, failures INTEGER NOT NULL)");
    // Deploying a key recreates the object on its next visit. Pick up records saved without a key.
    if (configured(env) && ctx.waitUntil) ctx.waitUntil(this.schedule());
  }

  one(query, ...args) { return this.sql.exec(query, ...args).toArray()[0]; }
  inFlight() { return this.executing; }
  hasActive() { return this.executing > 0; }

  retryAt(lane, failures, error) {
    const base = lane === "intent" ? 5 : 30;
    // Four short retries for an individual record. Later retries stay at most daily;
    // new material can still reset its due date through the notebook triggers.
    let delay = failures < 4 ? base * 2 ** failures : DAY;
    const configurationError = error?.status === 503 || error?.providerStatus === 404;
    if (configurationError || error?.status === 429) {
      const previous = this.one("SELECT failures FROM learning_provider_retry WHERE lane=?", lane)?.failures || 0;
      const interval = configurationError ? 1800 : 60;
      delay = Math.max(delay, Math.min(DAY, interval * 2 ** Math.min(previous, 12)));
      this.sql.exec("INSERT OR REPLACE INTO learning_provider_retry(lane,due,failures) VALUES(?,?,?)",
        lane, second() + delay, Math.min(previous + 1, 12));
    }
    return second() + delay;
  }

  laneReady(lane) {
    return !this.one("SELECT 1 FROM learning_provider_retry WHERE lane=? AND due>?", lane, second());
  }

  event(uid, rid, eid) {
    if (typeof rid !== "string" || !UUID.test(rid) || typeof eid !== "string" || !UUID.test(eid)) throw new HttpError(400, "请先保存这段对话。");
    const item = this.store.get(uid, rid);
    const event = item?.events.find(turn => turn.id === eid);
    if (!event) throw new HttpError(404, "找不到这段对话。");
    return { item, event };
  }

  source(item, event) {
    return event.mode === "solve" && item.sourceConversationId && item.sourceEventId ?
      [item.sourceConversationId, item.sourceEventId] : [item.id, event.id];
  }

  live(uid, item, event) {
    return this.one(`SELECT uid,rid,eid,state,generation,length(preview) AS characters FROM learning_jobs
      WHERE uid=? AND source_rid=? AND source_eid=? AND ${ACTIVE}`, uid, ...this.source(item, event));
  }

  cachedAnswer(uid, rid, event, answer, accepted, labels, afterCommit) {
    const action = activity(event), ref = turnRef(uid, rid, event.id);
    const saved = this.storage.transactionSync(() => {
      if (!this.store.saveAnswer(uid, rid, event.id, answer)) return false;
      this.metrics.accept(ref, action, accepted);
      this.metrics.finish(ref, false);
      this.activity.capture({uid,rid,eid:event.id,ref,action,status:"pending",at:accepted,labels},
        {uid,rid,eid:event.id,ref,action,status:"success"});
      return true;
    });
    if (saved) {
      if (afterCommit) afterCommit.push(() => logLearningUsage(uid, action, accepted));
      else logLearningUsage(uid, action, accepted);
    }
    return { status: 200, data: answer };
  }

  async start(uid, body, progress = false, authorize) {
    const accepted = Date.now();
    const { recordId: rid, eventId: eid } = body || {};
    let { item, event } = this.event(uid, rid, eid);
    if (event.mode !== body.mode) throw new HttpError(409, "这段对话还未保存，请重试。");
    if (event.reply) return { status: 200, data: event.reply };
    const boundPractice = event.mode === "grade" || (event.mode === "followup" && event.relatedPractice);
    const savedPractice = event.mode === "practice";
    if (savedPractice && ((body.image != null && body.image !== "") ||
        (body.images != null && (!Array.isArray(body.images) || body.images.length)))) {
      throw new HttpError(409, "同类练习使用原题已保存的题图，请回到原题准备。");
    }
    let data = null, submitted = [];
    if (!boundPractice && !savedPractice) {
      ({ data, submitted } = await checkInput(body, pictureIds(item)));
      // Validation of inline legacy attachments may yield; re-read student state before claiming a turn.
      ({ item, event } = this.event(uid, rid, eid));
    }
    authorize?.();
    if (migrationFrozen(this.store)) throw new HttpError(503, "学习服务正在切换，请稍后重试。");
    if (event.reply) return { status: 200, data: event.reply };
    const result = this.enqueue(uid, item, event, body, data, submitted, accepted, progress);
    if (result.status === 202) await this.schedule();
    return result;
  }

  async submitQuestion(uid, body) {
    // Acknowledged uploads have a runnable job even if the tab closes immediately.
    const record = this.storage.transactionSync(() => {
      const item = this.store.startQuestion(uid,body.id,body.question,body.imageIds);
      const first = item.events.find(turn => turn.mode === "solve");
      if (first && !first.reply && !first.error && !item.sourceConversationId) {
        const material = savedMaterial(item,first);
        this.enqueue(uid,item,first,{mode:"solve"},material,[],Date.now(),true);
      }
      return item;
    });
    await this.schedule();
    return record;
  }

  saveRequestedTurns(uid, rid, snapshot, header, confirmWrite) {
    const ids = header.split(",").map(value => value.trim());
    if (ids.length>6 || ids.some(eid=>!UUID.test(eid)) || new Set(ids).size!==ids.length) {
      throw new HttpError(400,"提交的学习回合编号无效。");
    }
    const afterCommit = [];
    this.storage.transactionSync(() => {
      const terminal = Array.isArray(snapshot.events) && snapshot.events.filter(turn =>
        turn && ids.includes(turn.id) && (turn.reply || turn.error));
      if (terminal?.length) {
        const prior = this.store.get(uid,rid);
        if (terminal.some(turn=>!prior?.events.some(saved=>saved.id===turn.id && (saved.reply || saved.error)))) {
          throw new HttpError(409,"这次请求尚未得到后台结果，请刷新后重新提交。");
        }
      }
      const changed = this.store.put(uid,rid,snapshot);
      for (const eid of ids) {
        const requested = snapshot.events.find(turn=>turn.id===eid);
        if (!requested || !Number.isSafeInteger(requested.recentRequestedAt) || requested.recentRequestedAt<=0) {
          throw new HttpError(400,"请同时保存本次学习回合和请求时间。");
        }
        const {item,event} = this.event(uid,rid,eid);
        if (["mode","message","practiceId","relatedPractice","reveal","imageIds"].some(key=>!same(requested[key],event[key]))) {
          throw new HttpError(409,"回合内容已变化，请刷新后重新提交。");
        }
        if (event.reply || event.error || this.live(uid,item,event)) continue;
        if (event.recentRequestedAt!==requested.recentRequestedAt) throw new HttpError(409,"回合已有更新，请刷新后重新提交。");
        if (["followup","grade"].includes(event.mode)) text(event.message ?? "", "本次作答或提问", event.mode !== "grade" || !event.imageIds?.length);
        text(item.recognizedQuestion || item.question,"题目",!pictureIds(item).length);
        this.enqueue(uid,item,event,{mode:event.mode},null,[],Date.now(),true,afterCommit);
      }
      confirmWrite?.(changed);
    });
    for (const notify of afterCommit) notify();
  }

  enqueue(uid, item, event, body, data, submitted, accepted, progress, afterCommit) {
    const rid = item.id, eid = event.id;
    const boundPractice = event.mode === "grade" || (event.mode === "followup" && event.relatedPractice);
    requireRootPractice(event, body);
    const pending = { status: 202, data: progress ? { state: "pending", delivery: "progress" } : { state: "pending" } };
    if (this.live(uid, item, event)) return pending;
    if (["practice", "grade"].includes(event.mode) && this.store.kind(uid, rid) !== "question") throw new HttpError(409, "同类练习仅适用于已经收录的具体题目。");
    if (boundPractice) {
      const practice = practiceFor(item, event);
      if (event.mode === "grade" && gradeInput(event, practice).action === "reveal") {
        const reference = this.store.practiceReference(uid, rid, practice.id, practice.reply.answer);
        if (reference) {
          const answer = publicReply(reference.referenceAnswer);
          return this.cachedAnswer(uid, rid, event, answer, accepted, item.classification, afterCommit);
        }
      }
    }
    if (event.mode === "solve" && item.sourceReplyPending) throw new HttpError(409, "这道题使用原对话中的解答，请回到原对话查看。");
    const reused = event.mode === "followup" && this.store.derivedAnswer(uid, rid, eid);
    if (reused) return this.cachedAnswer(uid, rid, event, reused, accepted, item.classification, afterCommit);
    const stamp = event.recentRequestedAt || event.created || 0;
    const failed = this.one("SELECT stamp,error FROM learning_jobs WHERE uid=? AND rid=? AND eid=? AND state='failed'", uid, rid, eid);
    if (failed && failed.stamp === stamp) return { status: 202, data: pending.data };
    const depth = this.one(`SELECT count(*) AS total, count(CASE WHEN uid=? THEN 1 END) AS personal
      FROM learning_jobs WHERE ${ACTIVE}`, uid);
    if (depth.personal >= 6 || depth.total >= 48) throw new QueueFull();
    const generation = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const high = stepExplanation(this.store, uid, item, event, data, submitted);
    const useSaved = boundPractice || event.mode === "practice" ||
      (event.mode === "followup" && item.events.some(turn => turn.mode === "practice") && !submitted.length);
    const material = !data || useSaved || same(data, savedMaterial(item, event)) ? null : data;
    const input = material && JSON.stringify(material);
    const inline = submitted.length ? JSON.stringify(submitted) : null;
    // SQLite limits a whole physical row. Leave room for the largest UTF-8 progress preview too.
    const chunked = Buffer.byteLength(input || "") + Buffer.byteLength(inline || "") > 1_500_000;
    this.storage.transactionSync(() => {
      this.metrics.accept(turnRef(uid, rid, eid), activity(event), accepted);
      this.activity.capture({uid,rid,eid,action:activity(event),status:"pending",at:accepted,labels:item.classification});
      this.sql.exec(`INSERT OR REPLACE INTO learning_jobs(uid,rid,eid,source_rid,source_eid,stamp,state,generation,input,inline_images,step_high,usage_action,accepted_ms)
        VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?,?)`, uid, rid, eid, ...this.source(item, event), stamp, generation,
        chunked ? EXTERNAL_INPUT : input, chunked ? null : inline, Number(high), activity(event), accepted);
      if (chunked) {
        const bytes = Buffer.from(JSON.stringify([material, submitted]));
        let part = 0;
        for (const chunk of splitBytes(bytes)) {
          this.sql.exec("INSERT INTO learning_input_parts(uid,rid,eid,part,bytes) VALUES(?,?,?,?,?)",
            uid, rid, eid, part++, chunk);
        }
      }
    });
    return pending;
  }

  waiting() {
    // Rotate accounts, preserving arrival order within each account. New accounts
    // join the back. A sleeping retry does not occupy an execution slot.
    return this.sql.exec(`SELECT j.uid,j.rid,j.eid,ROW_NUMBER() OVER(PARTITION BY j.uid ORDER BY j.rowid) AS depth
      FROM learning_jobs j LEFT JOIN learning_rotation r ON r.uid=j.uid
      LEFT JOIN learning_attempts a USING(uid,rid,eid) WHERE j.state='queued' AND COALESCE(a.due,0)<=?
      ORDER BY depth,COALESCE(r.rowid,9223372036854775807),j.rowid`, Date.now()).toArray();
  }

  readStatus(uid, rid, eid, cursor, withPhase = cursor != null) {
    const { item, event } = this.event(uid, rid, eid);
    if (event.reply) return { state: "done", reply: event.reply };
    const job = this.live(uid, item, event);
    if (!job) {
      const failed = this.one("SELECT error FROM learning_jobs WHERE uid=? AND rid=? AND eid=? AND state='failed'", uid, rid, eid);
      const error = failed?.error || event.error;
      return error ? { state: "failed", error } : { state: "interrupted" };
    }
    const pending = withPhase ? {state:"pending",phase:job.state} : {state:"pending"};
    if (job.state === "queued") {
      const retry = this.one("SELECT due FROM learning_attempts WHERE uid=? AND rid=? AND eid=?",job.uid,job.rid,job.eid);
      if (retry?.due > Date.now()) return {...pending, retrying:true};
      const index = this.waiting().findIndex(row => row.uid===job.uid && row.rid===job.rid && row.eid===job.eid);
      const occupied = this.one("SELECT count(*) AS n FROM learning_jobs WHERE state='running'").n;
      if (index >= 0 && occupied + index >= 2) return {...pending,queuePosition:index+1};
    }
    if (cursor == null) return pending;
    const match = CURSOR.exec(cursor);
    const reset = cursor !== "0" && (!match || match[1] !== job.generation || Number(match[2]) > job.characters);
    const offset = !reset && match ? Number(match[2]) : 0;
    const delta = job.characters > offset ? this.one("SELECT substr(preview,?) AS delta FROM learning_jobs WHERE uid=? AND rid=? AND eid=?",
      offset + 1, job.uid, job.rid, job.eid).delta : "";
    return { ...pending, cursor: job.generation + "." + job.characters, delta, reset };
  }

  wait(key) {
    return new Promise(resolve => {
      let watchers = this.waiters.get(key);
      if (!watchers) this.waiters.set(key, watchers = new Set());
      const done = () => {
        clearTimeout(timer);
        watchers.delete(done);
        if (!watchers.size) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(done, 12_000);
      watchers.add(done);
    });
  }

  notify(key) { for (const done of this.waiters.get(key) || []) done(); }

  async status(uid, rid, eid, cursor = null, withPhase = cursor != null) {
    if (cursor != null && cursor !== "0" && !CURSOR.test(cursor)) throw new HttpError(400, "请重新连接这段回答。");
    let result = this.readStatus(uid, rid, eid, cursor, withPhase);
    if (result.state === "pending" && !this.pump) {
      // Repair a queued turn if the previous isolate disappeared before acknowledging setAlarm().
      await this.schedule();
      result = this.readStatus(uid, rid, eid, cursor, withPhase);
    }
    if (result.state !== "pending" || cursor == null || result.delta || result.reset || result.queuePosition || result.retrying) return result;
    const { item, event } = this.event(uid, rid, eid);
    await this.wait(turnKey(uid, ...this.source(item, event)));
    return this.readStatus(uid, rid, eid, cursor, withPhase);
  }

  finish(job, answer, error = "", reference = null, reviewedReference = null, cause = null) {
    const { uid, rid, eid, generation } = job;
    const reason=error ? (cause==="worker_restart" ? cause : errorCategory(cause)) : "";
    const saved = this.storage.transactionSync(() => {
      if (!this.one("SELECT 1 AS ok FROM learning_jobs WHERE uid=? AND rid=? AND eid=? AND generation=? AND state='running'", uid, rid, eid, generation)) return;
      const visible = this.store.saveAnswer(uid, rid, eid, answer, error, reference, reviewedReference);
      if (error && visible) {
        this.sql.exec("UPDATE learning_jobs SET state='failed',input=NULL,inline_images=NULL,preview='',error=? WHERE uid=? AND rid=? AND eid=?", error, uid, rid, eid);
        this.sql.exec("DELETE FROM learning_input_parts WHERE uid=? AND rid=? AND eid=?", uid, rid, eid);
      } else this.sql.exec("DELETE FROM learning_jobs WHERE uid=? AND rid=? AND eid=?", uid, rid, eid);
      if (visible) {
        this.metrics.finish(turnRef(uid, rid, eid), Boolean(error), cause);
        if (job.usage_action) this.activity.capture({uid,rid,eid,action:job.usage_action,status:error?"failed":"success",reason});
      }
      return visible;
    });
    this.notify(turnKey(uid, job.source_rid, job.source_eid));
    if (saved) logLearningUsage(uid, job.usage_action, job.accepted_ms, Boolean(error));
    if (saved && error && job.usage_action) this.onError?.(turnRef(uid,rid,eid),reason);
    return saved;
  }

  requeue(job, limit, delay, cause) {
    const {uid, rid, eid} = job;
    const tries = this.one("SELECT tries FROM learning_attempts WHERE uid=? AND rid=? AND eid=?", uid, rid, eid)?.tries || 0;
    if (tries >= limit) return false;
    this.storage.transactionSync(() => {
      this.metrics.retry(turnRef(uid, rid, eid), cause, cause === "worker_restart");
      this.sql.exec("INSERT OR REPLACE INTO learning_attempts VALUES(?,?,?,?,?)", uid, rid, eid, tries + 1,
        Date.now() + Math.max(delay, 2000 * 4**tries));
      this.sql.exec("UPDATE learning_jobs SET state='queued',generation=?,preview='' WHERE uid=? AND rid=? AND eid=?",
        crypto.randomUUID().replaceAll("-", "").slice(0,16), uid, rid, eid);
    });
    this.notify(turnKey(uid, job.source_rid, job.source_eid));
    if (job.usage_action) this.onError?.(turnRef(uid,rid,eid),cause==="worker_restart" ? cause : errorCategory(cause));
    return true;
  }

  async answer(job, deadline) {
    const { uid, rid, eid } = job;
    let attempt, failure;
    const measure = (context, mode, effort, stage) => {
      const tracked = new ModelAttempt(context, mode, effort, stage);
      tracked.onTiming = snapshot => recordAttemptTiming(this.store, turnRef(uid,rid,eid), snapshot);
      return tracked;
    };
    try {
      const { item, event } = this.event(uid, rid, eid);
      if (!this.one("SELECT 1 AS ok FROM accounts WHERE id=? AND enabled=1", uid)) throw new HttpError(403, "账号已停用。");
      const reused = event.reply || (event.mode === "followup" && this.store.derivedAnswer(uid, rid, eid));
      if (reused) { this.finish(job, reused); return; }
      const task = event.mode === "solve" ? backgroundRef("task",uid,rid,"",null) : turnRef(uid,rid,eid);
      const env = this.metrics.meter(this.env,task,activity(event));
      requireRootPractice(event);
      let material, inline;
      const savedOnly = event.mode === "practice" || event.mode === "grade" || (event.mode === "followup" && event.relatedPractice);
      if (!savedOnly && job.input === EXTERNAL_INPUT) {
        const parts = Array.from(this.sql.exec("SELECT bytes FROM learning_input_parts WHERE uid=? AND rid=? AND eid=? ORDER BY part",
          uid, rid, eid), row => Buffer.from(row.bytes));
        [material, inline] = JSON.parse(Buffer.concat(parts).toString("utf8"));
      } else if (!savedOnly) {
        material = job.input && JSON.parse(job.input);
        inline = job.inline_images && JSON.parse(job.inline_images);
      }
      let buffer = "", published = 0, lastWrite = 0;
      const preview = delta => {
        if (published >= 256 * 1024) return;
        buffer += delta.slice(0, 256 * 1024 - published - buffer.length);
        if (!buffer || (lastWrite && buffer.length < 2048 && Date.now() - lastWrite < 900)) return;
        this.sql.exec("UPDATE learning_jobs SET preview=preview||? WHERE uid=? AND rid=? AND eid=? AND generation=? AND state='running'",
          buffer, uid, rid, eid, job.generation);
        if (published === 0) this.metrics.firstOutput(turnRef(uid, rid, eid));
        published += buffer.length;
        buffer = "";
        lastWrite = Date.now();
        attempt.visible();
        this.notify(turnKey(uid, job.source_rid, job.source_eid));
      };
      const prior = item.events.slice(0, item.events.findIndex(turn => turn.id === eid));
      const photoTurn = event.mode === "followup" && (event.imageIds ? event : prior.findLast(turn =>
        turn.reply && !turn.error && turn.imageIds && (
          (turn.mode === "followup" && turn.relatedPractice === event.relatedPractice) ||
          (turn.mode === "grade" && turn.practiceId === event.relatedPractice))));
      const high = !photoTurn && job.step_high && stepExplanation(this.store, uid, item, event, material, inline || []);
      const effort = high ? "high" : "xhigh";
      let answer, reference, reviewedReference;
      if (event.mode === "grade") {
        const practice = practiceFor(item, event);
        const input = gradeInput(event, practice);
        const key = this.store.practiceReference(uid, rid, practice.id, practice.reply.answer);
        if (input.action === "reveal" && key) {
          this.finish(job, publicReply(key.referenceAnswer));
          return;
        }
        const images = pictures(this.store, uid, event);
        if (key) {
          attempt = measure(job, "grade", effort, "assessment");
          const assessment = await assessPractice(env, input, key, { effort, deadline, attempt, images });
          const current = this.store.practiceReference(uid, rid, practice.id, practice.reply.answer);
          if (!current && !this.store.get(uid, rid)) { this.finish(job, null); return; }
          if (assessment.needsReview || !current || current.referenceAnswer !== key.referenceAnswer || current.gradingCriteria !== key.gradingCriteria) {
            attempt.finish();
            const independent = { ...job, generation: crypto.randomUUID().replaceAll("-", "").slice(0, 16) };
            attempt = measure(independent, "grade", effort, "independent_review");
            const reviewed = await reviewPractice(env, input, { effort, deadline, attempt, images });
            answer = { ...publicReply(reviewed.feedback), verdict: reviewed.verdict };
            reviewedReference = current && { question: input.practice, referenceAnswer: reviewed.referenceAnswer, gradingCriteria: reviewed.gradingCriteria,
              previousReferenceAnswer: current.referenceAnswer, previousGradingCriteria: current.gradingCriteria };
          } else answer = { ...publicReply(assessment.feedback), verdict: assessment.verdict };
        } else {
          attempt = measure(job, "grade", effort, "legacy");
          answer = input.action === "reveal"
            ? publicReply(await modelOutput(env, policy.independentGradeInstructions, input, [], { preview, effort, deadline, attempt }))
            : await reply(env, input, images, false, null, effort, deadline, attempt);
        }
      } else if (event.mode === "practice") {
        const input = practiceInput(item, event);
        attempt = measure(job, "practice", effort);
        reference = await generatePractice(env, input, pictures(this.store, uid, item), { effort, deadline, attempt });
        answer = publicReply(reference.question);
      } else {
        const scoped = event.mode === "followup" && (event.relatedPractice || item.events.some(turn => turn.mode === "practice"));
        material = scoped ? followupInput(item, event) : material || savedMaterial(item, event);
        if (event.mode === "followup" && !event.relatedPractice) material.history = withRecheck(item,material.history || []);
        const images = scoped && event.relatedPractice ? [] : inline?.length ? inline : pictures(this.store, uid, item);
        if (photoTurn) {
          const attached = pictures(this.store, uid, photoTurn);
          const source = photoTurn.id === eid ? "本次追问" : "此前作答或追问";
          material = { ...material, 图片顺序: `前 ${images.length} 张为原题，后 ${attached.length} 张来自${source}，可能是学生的草稿或补充材料。` };
          images.push(...attached);
        }
        attempt = measure(job, event.mode, effort);
        if (event.mode === "followup" && event.relatedPractice) {
          answer = publicReply(await modelOutput(env, policy.practiceFollowupInstructions, material, images, { preview, effort, deadline, attempt }));
        } else {
          answer = await reply(env, material, images, this.store.kind(uid, rid) !== "question", preview, effort, deadline, attempt);
        }
      }
      // A JSON response may have no streamed preview. Mark it when the complete answer is readable.
      if (this.finish(job, answer, "", reference, reviewedReference)) attempt.visible();
    } catch (err) {
      failure = err;
      if (err.retryable && this.requeue(job, err.retryLimit ?? 2, err.retryAfterMs || 0, err)) return;
      this.finish(job, null, err instanceof HttpError ? err.message : "模型服务暂时未能完成回答，请稍后重试。", null, null, err);
    } finally {
      attempt?.finish(failure);
    }
  }

  async intent(job) {
    const { uid, rid, eid, due, failures } = job;
    if (due === -1 && !eid) {
      this.storage.transactionSync(() => {
        const current = this.store.get(uid, rid);
        if (!current) return;
        if (current.sourceConversationId) this.store.detachChild(uid, current);
        else {
          this.store.chatTurns(uid, current, current.events);
          this.sql.exec("UPDATE record_intents SET due=NULL WHERE uid=? AND rid=? AND eid='' AND due=-1", uid, rid);
        }
      });
      return;
    }
    const key = [uid, rid, eid], item = this.store.get(uid, rid);
    if (!item) return;
    const evidence = intentEvidence(item, eid);
    const ref = backgroundRef("intake", uid, rid, eid, evidence);
    this.metrics.accept(ref, "intake");
    const lease = second() + 45;
    this.sql.exec("UPDATE record_intents SET due=? WHERE uid=? AND rid=? AND eid=? AND due=?", lease, ...key, due);
    let kind, error;
    try {
      const photos = evidence.ids.length ? pictures(this.store, uid, {imageIds:evidence.ids}) : [];
      kind = await decide(this.metrics.meter(this.env, eid ? turnRef(uid,rid,eid) : backgroundRef("task",uid,rid,"",null), "intake"), evidence.text, photos, evidence.prior);
    } catch (cause) { error = cause; }
    this.storage.transactionSync(() => {
      const current = this.store.get(uid, rid);
      if (!current || !this.one("SELECT 1 AS ok FROM record_intents WHERE uid=? AND rid=? AND eid=? AND kind='pending' AND due=?", ...key, lease) ||
          !same(evidence, intentEvidence(current, eid))) return this.metrics.cancel(ref);
      if (!kind) {
        this.metrics.retry(ref, error);
        this.sql.exec("UPDATE record_intents SET failures=MIN(failures+1,5),due=? WHERE uid=? AND rid=? AND eid=?", this.retryAt("intent", failures, error), ...key);
        return;
      }
      this.metrics.finish(ref, false);
      this.sql.exec("DELETE FROM learning_provider_retry WHERE lane='intent'");
      const savedKind = kind === "uncertain" ? "pending" : kind;
      if (savedKind === "pending") this.metrics.awaitConfirmation(ref);
      this.sql.exec("UPDATE record_intents SET kind=?,due=NULL,failures=0 WHERE uid=? AND rid=? AND eid=?", savedKind, ...key);
      if (eid) {
        if (savedKind === "question") this.store.linkQuestion(uid, current, current.events.find(e => e.id === eid));
      } else if (savedKind === "question") {
        this.sql.exec("DELETE FROM record_intents WHERE uid=? AND rid=? AND eid<>'' AND kind='pending'", uid, rid);
        if (!current.classification) this.sql.exec("INSERT OR IGNORE INTO classification_jobs(uid,rid,due) VALUES(?,?,0)", uid, rid);
      } else {
        this.sql.exec("DELETE FROM classification_jobs WHERE uid=? AND rid=?", uid, rid);
        this.store.chatTurns(uid, current, current.events);
      }
    });
  }

  async label(job, deadline) {
    const { uid, rid } = job;
    const record = this.store.get(uid, rid);
    if (!record) return;
    const pids = pictureIds(record), source = record.batchSource;
    const group = [{...job, number:source?.number, material:classifyMaterial(record)}];
    // Only group new jobs with identical evidence. A failed row gets a fresh, independent call.
    if (!job.failures && pids.length && source?.id && source.number && source.page && !source.excluded) {
      const siblings = this.sql.exec("SELECT j.rid,j.due,j.failures " + READ_LABELS +
        " JOIN records r ON r.uid=j.uid AND r.id=j.rid WHERE j.uid=? AND j.rid<>? AND j.failures=0 AND j.due<=?" +
        " AND json_extract(r.body,'$.batchSource.id')=? AND json_extract(r.body,'$.batchSource.page')=?" +
        " ORDER BY j.due,j.rowid LIMIT ?",uid,rid,second(),source.id,source.page,pageLabelLimit-1).toArray();
      for (const sibling of siblings) {
        const item=this.store.get(uid,sibling.rid);
        if (item?.batchSource?.number && !item.batchSource.excluded && same(pids,pictureIds(item))) {
          group.push({...sibling,number:item.batchSource.number,material:classifyMaterial(item)});
        }
      }
    }
    const lease = second() + 900;
    for (const row of group) {
      row.ref=backgroundRef("label",uid,row.rid,"",[row.material,pids]);
      this.metrics.accept(row.ref,"label");
      this.sql.exec("UPDATE classification_jobs SET due=? WHERE uid=? AND rid=? AND due=?", lease, uid, row.rid, row.due);
    }
    let results=[], error;
    try {
      const env=this.metrics.meter(this.env,backgroundRef("task",uid,source?.id || rid,"",null),"label");
      const photos=pictures(this.store,uid,record);
      results=group.length>1 ? await classifyPage(env,group,photos,deadline) :
        [await classify(env,group[0].material,photos,deadline)];
    } catch (cause) { error = cause; }
    this.storage.transactionSync(() => {
      // A shared upstream failure must only advance the provider backoff once.
      const retryTime=error && !(group.length>1 && error instanceof SyntaxError) ? this.retryAt("label",job.failures,error) : 0;
      for (const [index,{rid,ref,material}] of group.entries()) {
        const current = this.store.get(uid, rid);
        if (!current || !this.one("SELECT 1 AS ok FROM classification_jobs WHERE uid=? AND rid=? AND due=?", uid, rid, lease) ||
            this.store.kind(uid, rid) !== "question" || !same(material, classifyMaterial(current)) || !same(pids, pictureIds(current))) {
          this.metrics.cancel(ref);
          continue;
        }
        const labels=results[index];
        if (!labels) {
          this.metrics.retry(ref,error || {modelCategory:"invalid_output"});
          this.sql.exec("UPDATE classification_jobs SET failures=MIN(failures+1,5),due=? WHERE uid=? AND rid=?",retryTime,uid,rid);
          continue;
        }
        this.metrics.finish(ref, false);
        this.sql.exec("DELETE FROM learning_provider_retry WHERE lane='label'");
        this.store.setLabels(uid, rid, labels);
        this.activity.setLabels(uid, rid, labels);
        this.sql.exec("DELETE FROM classification_jobs WHERE uid=? AND rid=?", uid, rid);
      }
    });
  }

  nextTime() {
    const wake = this.one(`SELECT MIN(CASE WHEN j.state='running' THEN 0 ELSE COALESCE(a.due,0) END) AS due
      FROM learning_jobs j LEFT JOIN learning_attempts a USING(uid,rid,eid) WHERE ${ACTIVE}`).due;
    if (wake != null && wake <= Date.now()) return Date.now();
    if (this.one("SELECT 1 " + READ_INTENTS + " AND t.due=-1 LIMIT 1")) return Date.now();
    if (!configured(this.env)) return wake;
    const i = this.one("SELECT MIN(t.due) AS due " + READ_INTENTS + " AND t.due>=0").due;
    const c = this.one("SELECT MIN(j.due) AS due " + READ_LABELS).due;
    const gates = Object.fromEntries(this.sql.exec("SELECT lane,due FROM learning_provider_retry").toArray().map(r => [r.lane, r.due]));
    const times = wake == null ? [] : [wake / 1000];
    if (i != null) times.push(Math.max(i, gates.intent || 0));
    if (c != null) times.push(Math.max(c, gates.label || 0));
    return times.length ? Math.max(Date.now(), Math.min(...times) * 1000) : null;
  }

  writeAlarm(change) {
    const result = this.alarmWrites.then(change);
    this.alarmWrites = result.catch(() => {});
    return result;
  }

  schedule() {
    if (this.pump) { this.wakePump?.(); return; }
    return this.writeAlarm(async () => {
      const existing = await this.storage.getAlarm();
      if (this.pump) { this.wakePump?.(); return; }
      const times = migrationFrozen(this.store) ? [] : [this.nextTime(), this.batches?.nextTime()].filter(time => time != null);
      const next = times.length ? Math.max(Date.now(),Math.min(...times)) : null;
      if (next == null) {
        if (existing != null) await this.storage.deleteAlarm();
      } else if (existing !== next && !(existing != null && existing <= Date.now() && next <= Date.now())) {
        await this.storage.setAlarm(next);
      }
    });
  }

  // A DO alarm cannot interrupt its own running callback. Arm a disposable
  // timer only for lanes that could actually start work before another reply.
  nextWake(running) {
    const times = [];
    if (this.one("SELECT count(*) AS n FROM learning_jobs WHERE state='running'").n < 2) {
      times.push(this.one(`SELECT MIN(a.due) AS due FROM learning_jobs j
        JOIN learning_attempts a USING(uid,rid,eid) WHERE j.state='queued'`).due);
      if (this.batches && !running.has("batch")) times.push(this.batches.nextTime());
    }
    if (!running.has("intent") && configured(this.env)) {
      const job = this.one("SELECT MIN(t.due) AS due " + READ_INTENTS);
      if (job.due != null) {
        const gate = this.one("SELECT due FROM learning_provider_retry WHERE lane='intent'");
        times.push(Math.max(job.due, gate?.due || 0) * 1000);
      }
    }
    return Math.min(...times.filter(Number.isFinite));
  }

  async drain() {
    this.batches?.recoverInterrupted();
    // A crashed dispatcher cannot know the provider outcome. Allow one recovery
    // attempt using the original event/stage key, even across repeated restarts.
    for (const job of this.sql.exec("SELECT * FROM learning_jobs WHERE state='running'").toArray()) {
      if (!this.requeue(job, 1, 0, "worker_restart")) this.finish(job, null, INTERRUPTED, null, null, "worker_restart");
    }
    const running = new Map();
    const launch = (key, fn) => {
      this.executing++;
      const work = fn().finally(() => { running.delete(key); this.executing--; });
      running.set(key, work);
    };
    const deadline = Date.now() + 875_000;
    while (true) {
      // Service new work in this alarm while it has enough time. Keep late arrivals queued
      // for the next fresh alarm; active requests have their own abort bound at deadline.
      if (migrationFrozen(this.store) || deadline - Date.now() < 120_000) { await Promise.allSettled(running.values()); break; }
      this.sql.exec("DELETE FROM learning_rotation WHERE uid NOT IN (SELECT uid FROM learning_jobs WHERE state='queued')");
      this.sql.exec("INSERT OR IGNORE INTO learning_rotation(uid) SELECT uid FROM learning_jobs WHERE state='queued' ORDER BY rowid");
      let active = this.one("SELECT count(*) AS n FROM learning_jobs WHERE state='running'").n;
      for (let slot = active; slot < 2; slot++) {
        const next = this.waiting()[0];
        if (!next) break;
        const job = this.one("SELECT * FROM learning_jobs WHERE uid=? AND rid=? AND eid=?",next.uid,next.rid,next.eid);
        this.sql.exec("INSERT OR REPLACE INTO learning_rotation(uid) VALUES(?)",job.uid);
        this.sql.exec("UPDATE learning_jobs SET state='running' WHERE uid=? AND rid=? AND eid=?", job.uid, job.rid, job.eid);
        launch(turnKey(job.uid, job.rid, job.eid), () => this.answer(job, deadline));
        active++;
      }
      if (!running.has("intent")) {
        const due = configured(this.env) && this.laneReady("intent") ? second() : -1;
        const job = this.one("SELECT t.uid,t.rid,t.eid,t.due,t.failures " + READ_INTENTS + " AND t.due<=? ORDER BY t.due,t.rowid LIMIT 1", due);
        if (job) launch("intent", () => this.intent(job));
      }
      if (this.batches && !running.has("batch") && active < 2) {
        const batch = this.batches.next();
        if (batch) launch("batch", () => this.batches.process(batch.uid,batch.id,this.env,deadline));
      }
      // Protect the student-facing lane; an already running classifier can finish concurrently.
      if (configured(this.env) && ![...running.keys()].some(k => k !== "intent") && this.laneReady("label")) {
        const job = this.one("SELECT j.uid,j.rid,j.due,j.failures " + READ_LABELS + " WHERE j.due<=? ORDER BY j.due,j.rowid LIMIT 1", second());
        if (job) launch("label", () => this.label(job, deadline));
      }
      if (!running.size) {
        // A deleted question or superseded intent may have lost its job on
        // older releases. Never expire a live job based on elapsed time.
        if (!this.one("SELECT 1 FROM record_intents WHERE due IS NOT NULL LIMIT 1")) this.metrics.closeOrphans("intake");
        if (!this.one("SELECT 1 FROM classification_jobs LIMIT 1")) this.metrics.closeOrphans("label");
        break;
      }
      const dueAt = this.nextWake(running);
      let timer;
      if (dueAt < deadline - 120_000) timer = setTimeout(() => this.wakePump?.(), Math.max(1, dueAt - Date.now()));
      const wake = new Promise(resolve => { this.wakePump = resolve; });
      try { await Promise.race([...running.values(), wake]); }
      catch (error) {
        await Promise.allSettled(running.values());
        throw error;
      }
      finally { clearTimeout(timer); this.wakePump = null; }
    }
  }

  async alarm() {
    if (this.pump) return this.pump;
    if (migrationFrozen(this.store)) return;
    // The next wake is installed before changing queued -> running. A host restart
    // can therefore recover the durable state even when the student has gone offline.
    this.pump = this.writeAlarm(() => this.storage.setAlarm(Date.now() + 60_000)).then(() => this.drain());
    let completed = false;
    try { await this.pump; completed = true; }
    finally {
      this.pump = null;
      if (completed) await this.schedule();
      else await this.writeAlarm(() => this.storage.setAlarm(Date.now() + 60_000));
    }
  }
}
