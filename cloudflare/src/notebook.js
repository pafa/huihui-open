import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { notebookSchema } from "./schema.js";
import { policy } from "./learning-policy.js";
import { LargeBodies } from "./large-body.js";
import { HttpError } from "./http.js";
import { questionBody } from "../../web/question-body.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const URL_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
const modes = new Set(["solve", "followup", "practice", "grade"]);
const ownedFields = ["classification", "sourceConversationId", "sourceEventId", "sourceReplyPending", "batchSource"];
const immutableTurnFields = ["mode", "created", "message", "label"];
const practiceContextFields = ["stepSource", "practiceId", "relatedPractice", "reveal", "imageIds", "assisted"];
export const REVEAL_MESSAGE = "请直接给出这道练习题的参考答案和解题步骤。";

function requestsPracticeReference(turn) {
  return turn.mode === "grade" && turn.reveal === true && typeof turn.message === "string" && turn.message.trim() === REVEAL_MESSAGE;
}

function invalid(message) {
  throw Object.assign(new Error(message), {status: 400});
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value) {
  return Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
}

function turnText(event) {
  return [event.message, event.label].find(value => typeof value === "string" && value.trim())?.trim() || "";
}

export function pictureIds(item) {
  if (!Object.hasOwn(item, "imageIds")) return item.imageId ? [item.imageId] : [];
  const ids = item.imageIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 8) invalid("每道图片题可附 1 至 8 张原图。");
  if (ids.some(id => typeof id !== "string" || !UUID.test(id))) invalid("题图编号无效。");
  if (new Set(ids).size !== ids.length || (item.imageId && !ids.includes(item.imageId))) invalid("题图编号重复或与原图不一致。");
  return ids;
}

function validateRecord(id, item) {
  if (!object(item) || Object.hasOwn(item, "summaryOnly") || typeof id !== "string" || !id || item.id !== id) invalid("题目编号无效。");
  if (typeof item.question !== "string" || !timestamp(item.created) || typeof item.known !== "boolean" ||
      !timestamp(Object.hasOwn(item, "knownUpdated") ? item.knownUpdated : 0) || !Array.isArray(item.events)) invalid("题目记录不完整。");
  for (const key of ["imageId", "recognizedQuestion"]) {
    if (Object.hasOwn(item, key) && typeof item[key] !== "string") invalid("题图信息格式有误。");
  }
  const ids = new Set(), exercises = new Set();
  for (const event of item.events) {
    if (!object(event) || typeof event.id !== "string" || !event.id || ids.has(event.id) || !modes.has(event.mode)) invalid("题目的对话记录无效。");
    if (Object.hasOwn(event, "recentRequestedAt") && !timestamp(event.recentRequestedAt)) invalid("这次请求的时间无效。");
    const photoAnswer = event.mode === "grade" && !event.reveal && exercises.has(event.practiceId);
    if (Object.hasOwn(event, "imageId") || (Object.hasOwn(event, "imageIds") && event.mode !== "followup" && !photoAnswer)) {
      invalid("本轮附图只能用于追问或练习作答。");
    }
    pictureIds(event);
    ids.add(event.id);
    const reply = event.reply;
    if (reply != null && (!object(reply) || typeof reply.answer !== "string" || !Array.isArray(reply.steps) ||
        !reply.steps.every(s => typeof s === "string") || typeof reply.tip !== "string")) invalid("题目解答格式有误。");
    if (event.mode === "practice" && reply?.answer.trim() && !event.error) exercises.add(event.id);
  }
}

function uuid5(namespace, name) {
  const bytes = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name, "utf8").digest();
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const id = bytes.subarray(0, 16).toString("hex");
  return [id.slice(0,8), id.slice(8,12), id.slice(12,16), id.slice(16,20), id.slice(20)].join("-");
}

export function derivedId(uid, rid, eid) {
  // Python uuid5(NAMESPACE_URL, json.dumps([...])) also escapes non-ASCII UTF-16 code units.
  const quoted = ["huihui-question", uid, rid, eid].map(s => JSON.stringify(s).replace(/[\u007f-\uffff]/g,
    unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")));
  return uuid5(URL_NAMESPACE, "[" + quoted.join(", ") + "]");
}

function populateSolve(child, answer) {
  let event = child.events.find(e => e.mode === "solve");
  if (event?.reply) return;
  if (!event) {
    event = {id: uuid5(child.id, "source-solve"), mode: "solve", created: child.created};
    child.events.unshift(event);
  }
  if (answer) Object.assign(event, {reply: answer, error: ""});
  else if (!event.error) event.error = "原对话的解答还未保存，可以重新解答这道题。";
}

function copyPresent(target, source, keys) {
  for (const key of keys) if (Object.hasOwn(source, key)) target[key] = source[key];
}

export function confirmedLabels(labels, stage) {
  const updated = {...labels, stage, grade: policy.labels.grades[stage].includes(labels.grade) ? labels.grade : "", stageBasis: "confirmed"};
  delete updated.stageQuote;
  delete updated.stageImage;
  return updated;
}

export class NotebookStore {
  constructor(storage) {
    this.storage = storage;
    this.sql = storage.sql;
    storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS huihui_store_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL)");
      const version = this.one("SELECT value FROM huihui_store_meta WHERE name='schemaVersion'")?.value;
      if (version === String(notebookSchema.version)) {
        for (const name of ["practice_references", "session_devices", "study_batches", "study_batch_pictures"]) {
          if (!this.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)) {
            this.sql.exec(notebookSchema.tables.find(table => table.name === name).sql);
          }
        }
        if (!this.one("SELECT 1 FROM sqlite_master WHERE type='index' AND name='batch_picture_refs'")) {
          this.sql.exec(notebookSchema.indexes.find(ddl => ddl.startsWith("CREATE INDEX batch_picture_refs ")));
        }
        return;
      }
      if (version !== undefined) throw Error("不支持当前云端数据库版本。");
      for (const table of notebookSchema.tables) this.sql.exec(table.sql);
      for (const ddl of [...notebookSchema.indexes, ...notebookSchema.triggers]) this.sql.exec(ddl);
      this.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES('schemaVersion',?)", String(notebookSchema.version));
    });
    this.bodies = new LargeBodies(this.sql);
  }

  one(query, ...args) {
    return this.sql.exec(query, ...args).next().value ?? null;
  }

  get(uid, rid) {
    const row = this.one("SELECT body FROM records WHERE uid=? AND id=?", uid, rid);
    return row ? JSON.parse(this.bodies.text(uid,rid,row.body)) : null;
  }

  kind(uid, rid) {
    return this.one("SELECT kind FROM record_intents WHERE uid=? AND rid=? AND eid=''", uid, rid)?.kind ?? null;
  }

  revision(uid) {
    return this.one("SELECT version FROM notebook_versions WHERE uid=?", uid)?.version ?? 0;
  }

  // Only revision fingerprints survive between requests. Cold starts and an
  // evicted cursor return a complete index, never an incomplete delta.
  index(uid, tag, previous, focus) {
    const items = this.list(uid);
    this.indexes ??= new Map();
    const prior = this.indexes.get(uid);
    const base = prior?.tag === previous ? prior?.hashes : null;
    const hashes = new Map(), records = [];
    for (const item of items) {
      const digest = createHash("sha256").update(JSON.stringify(item)).digest("hex");
      hashes.set(item.id,digest);
      if (base?.get(item.id) === digest) continue;
      if (items.length >= 80 && item.id !== focus && !item.intentPending &&
          item.events.length && item.events.every(e => e.reply && !e.error)) {
        item.summaryOnly = true;
        item.events = item.events.map(({message,label,reply,...event}) => ({
          ...event, ...(message?.trim() ? {hasMessage:true} : {}), reply:{title:reply.title,verdict:reply.verdict}
        }));
      }
      records.push(item);
    }
    this.indexes.set(uid,{tag,hashes});
    if (this.indexes.size > 8) this.indexes.delete(this.indexes.keys().next().value);
    return base ? {records,removed:[...base.keys()].filter(id => !hashes.has(id)),base:previous} : {records};
  }

  list(uid, single = null) {
    const rows = this.sql.exec("SELECT r.id,r.body,i.kind,EXISTS(SELECT 1 FROM record_intents t WHERE t.uid=r.uid AND t.rid=r.id " +
      "AND t.due IS NOT NULL AND (t.kind='pending' OR t.due=-1)) AS pending, " +
      "(SELECT json_group_array(t.eid) FROM record_intents t WHERE t.uid=r.uid AND t.rid=r.id " +
      "AND i.kind<>'question' AND t.kind='pending' AND t.due IS NULL) AS confirmable FROM records r JOIN record_intents i " +
      "ON i.uid=r.uid AND i.rid=r.id AND i.eid='' WHERE r.uid=?" + (single ? " AND r.id=?" : ""), uid, ...(single ? [single] : []));
    const items = [], waiting = new Set();
    for (const row of rows) {
      const item = JSON.parse(this.bodies.text(uid,row.id,row.body));
      item.notebookKind = row.kind;
      if (row.kind !== "question") {
        delete item.classification;
        const turns = JSON.parse(row.confirmable);
        if (turns.length) item.confirmableTurns = turns;
      }
      if (item.sourceReplyPending) waiting.add(item.sourceConversationId);
      if (item.sourceReplyPending || row.pending) item.intentPending = true;
      delete item.sourceReplyPending;
      items.push(item);
    }
    for (const item of items) if (waiting.has(item.id)) item.intentPending = true;
    return items;
  }

  read(uid, rid, eid) {
    return this.storage.transactionSync(() => {
      const row = this.one("SELECT r.body,t.due FROM records r LEFT JOIN record_intents t ON t.uid=r.uid AND t.rid=r.id " +
        "AND t.eid='' WHERE r.uid=? AND r.id=?", uid, rid);
      if (!row) return null;
      const item = JSON.parse(this.bodies.text(uid,rid,row.body));
      const turn = item.events.find(e => e.id === eid);
      if (!turn) return null;
      if (!turn.reply || turn.error || !turn.recentRequestedAt) return false;
      if (turn.recentRead !== true) {
        turn.recentRead = true;
        this.updateBody(uid, item);
        if (row.due === null) this.sql.exec("UPDATE record_intents SET due=NULL WHERE uid=? AND rid=? AND eid='' AND due=-1", uid, rid);
      }
      return true;
    });
  }

  confirm(uid, rid, change) {
    return this.storage.transactionSync(() => {
      const item = this.get(uid, rid);
      if (!item) throw new HttpError(404, "找不到这段对话。");
      const rootKind = this.kind(uid, rid);
      if (Object.keys(change).length === 1 && typeof change.turn === "string") {
        const eid = change.turn;
        const intent = this.one("SELECT kind,due FROM record_intents WHERE uid=? AND rid=? AND eid=?", uid, rid, eid);
        if (intent?.kind === "question") return;
        if (intent?.kind !== "pending" || intent.due !== null || (eid && rootKind === "question"))
          throw new HttpError(409, "这条消息当前不需要确认收录。");
        this.sql.exec("UPDATE record_intents SET kind='question',due=NULL,failures=0 WHERE uid=? AND rid=? AND eid=?", uid, rid, eid);
        if (eid) {
          const turn = item.events.find(e => e.id === eid && e.mode === "followup");
          if (!turn) throw new HttpError(409, "这条追问已变化，请重新打开。");
          this.linkQuestion(uid, item, turn);
        } else {
          this.sql.exec("DELETE FROM record_intents WHERE uid=? AND rid=? AND eid<>'' AND kind='pending'", uid, rid);
          this.sql.exec("INSERT OR IGNORE INTO classification_jobs(uid,rid,due) VALUES(?,?,0)", uid, rid);
        }
        return;
      }
      const {stage, expectedStage} = change;
      if (Object.keys(change).length !== 2 || !policy.labels.stages.includes(stage) || typeof expectedStage !== "string" ||
          !Object.hasOwn(policy.labels.grades, expectedStage)) throw new HttpError(400, "请指定要确认的提问或学段。");
      const labels = item.classification;
      if (rootKind !== "question" || !labels?.stage) throw new HttpError(409, "请等原题归类完成后再确认。");
      if (labels.stageBasis === "confirmed" && labels.stage === stage) return;
      if (labels.stage !== expectedStage) throw new HttpError(409, "学段已更新，请核对后再确认。");
      item.classification = confirmedLabels(labels, stage);
      this.updateBody(uid, item);
    });
  }

  updateBody(uid, item) {
    this.sql.exec("UPDATE records SET body=? WHERE uid=? AND id=?", this.bodies.stored(uid,item.id,JSON.stringify(item)), uid, item.id);
    this.bodies.sweep(uid,item.id);
  }

  chatTurns(uid, item, events) {
    for (const event of events) {
      if (!object(event) || typeof event.id !== "string" || !event.id || event.mode !== "followup" ||
          event.practiceId || event.relatedPractice || !turnText(event)) continue;
      this.sql.exec("INSERT OR IGNORE INTO record_intents(uid,rid,eid) VALUES(?,?,?)", uid, item.id, event.id);
      const entry = this.one("SELECT kind FROM record_intents WHERE uid=? AND rid=? AND eid=?", uid, item.id, event.id);
      if (entry?.kind === "question") this.linkQuestion(uid, item, event);
    }
  }

  linkQuestion(uid, parent, event) {
    if (typeof parent === "string") parent = this.get(uid, parent);
    if (typeof event === "string") event = parent?.events.find(e => e.id === event);
    if (!parent || !event) return;
    const cid = derivedId(uid, parent.id, event.id);
    if (this.one("SELECT 1 FROM removed_records WHERE uid=? AND id=?", uid, cid)) return;
    const old = this.get(uid, cid);
    const text = turnText(event);
    const child = old ? structuredClone(old) : {id:cid, sourceConversationId:parent.id, sourceEventId:event.id,
      question:questionBody(text) || text, created:timestamp(event.created) ? event.created : parent.created, known:false, events:[]};
    if (child.sourceConversationId !== parent.id || child.sourceEventId !== event.id) return;
    if (!old && event.imageIds) child.imageIds = [...event.imageIds];
    if (event.reply || event.error) populateSolve(child, event.reply);
    if (!event.reply && !event.error && !child.events.some(e => e.mode === "solve" && e.reply)) child.sourceReplyPending = true;
    else delete child.sourceReplyPending;
    if (old) {
      if (!same(child, old)) this.updateBody(uid, child);
    } else {
      this.sql.exec("INSERT INTO records(uid,id,body) VALUES(?,?,?)", uid, cid, this.bodies.stored(uid,cid,JSON.stringify(child)));
      for (const id of pictureIds(child)) this.sql.exec("INSERT OR IGNORE INTO record_pictures(uid,rid,pid) VALUES(?,?,?)", uid, cid, id);
      this.sql.exec("UPDATE record_intents SET kind='question',due=NULL WHERE uid=? AND rid=? AND eid=''", uid, cid);
    }
  }

  detachChild(uid, child) {
    populateSolve(child);
    delete child.sourceReplyPending;
    this.updateBody(uid, child);
    this.sql.exec("UPDATE record_intents SET due=NULL WHERE uid=? AND rid=? AND eid='' AND due=-1", uid, child.id);
  }

  derivedAnswer(uid, rid, eid) {
    const child = this.get(uid, derivedId(uid, rid, eid));
    if (child?.sourceConversationId !== rid || child.sourceEventId !== eid) return null;
    return child.events.find(e => e.mode === "solve" && e.reply)?.reply ?? null;
  }

  mirroredAnswerSource(uid, rid, eid) {
    if (eid !== uuid5(rid, "source-solve")) return null;
    const child = this.get(uid, rid);
    const sourceRid = child?.sourceConversationId, sourceEid = child?.sourceEventId;
    if (!sourceRid || !sourceEid || rid !== derivedId(uid, sourceRid, sourceEid)) return null;
    const visible = child.events.find(turn => turn.id === eid && turn.mode === "solve")?.reply;
    const source = this.get(uid, sourceRid)?.events.find(turn => turn.id === sourceEid);
    return visible && same(visible, source?.reply) ? [sourceRid, sourceEid] : null;
  }

  keepDeletedSourceAnswer(uid, rid, event) {
    if (!this.one("SELECT 1 FROM removed_records WHERE uid=? AND id=?", uid, rid)) return false;
    const child = this.get(uid, derivedId(uid, rid, event.id));
    if (child?.sourceConversationId !== rid || child.sourceEventId !== event.id) return false;
    populateSolve(child, event.reply);
    delete child.sourceReplyPending;
    this.updateBody(uid, child);
    return true;
  }

  startQuestion(uid, rid, question, ids = []) {
    if (typeof question !== "string" || question.length > 8000 || !Array.isArray(ids) || (!question.trim() && !ids.length))
      invalid("请填写题目或附上题图。");
    const submitted = question.trim();
    question = questionBody(submitted) || submitted;
    const now = Date.now();
    const fresh = {id:rid, question, created:now, known:false, events:[{id:rid,mode:"solve",created:now,recentRequestedAt:now}]};
    if (ids.length) fresh.imageIds = ids;
    validateRecord(rid, fresh);
    return this.storage.transactionSync(() => {
      let item = this.get(uid, rid);
      if (item && (![submitted, question].includes(item.question) || JSON.stringify(pictureIds(item)) !== JSON.stringify(ids)))
        invalid("这次提交的内容已变化，请重新发送。");
      if (!item && !ids.length) {
        // Large-body summaries retain the first 180 code points. Check the full
        // question only for matching candidates, scoped to this account.
        const prefix = [...question].slice(0,180).join("");
        const rows = this.sql.exec(`SELECT id FROM records WHERE uid=? AND image_id IS NULL
          AND COALESCE(json_array_length(body,'$.imageIds'),0)=0 AND
          (json_extract(body,'$.question')=? OR (json_extract(body,'$."$huihuiLargeBody"') IS NOT NULL AND json_extract(body,'$.question')=?))
          ORDER BY json_extract(body,'$.created') DESC`, uid, question, prefix);
        for (const {id} of rows) {
          const candidate = this.get(uid, id);
          if (candidate.question === question && !pictureIds(candidate).length) { item = candidate; break; }
        }
      }
      if (!item) { this.mergeRecord(uid, rid, fresh); item = fresh; }
      const root = this.one("SELECT kind,due FROM record_intents WHERE uid=? AND rid=? AND eid=''", uid, item.id);
      return {...item, notebookKind:root.kind, intentPending:root.due != null};
    });
  }

  put(uid, rid, input) {
    validateRecord(rid, input);
    const item = structuredClone(input);
    for (const event of item.events) {
      delete event.recentRead;
      delete event.assisted;
      if (event.reply) delete event.reply.verdict;
    }
    for (const key of [...ownedFields, "notebookKind", "intentPending", "confirmableTurns"]) delete item[key];
    if (item.recognizedQuestion) item.recognizedQuestion = questionBody(item.recognizedQuestion);
    return this.storage.transactionSync(() => this.mergeRecord(uid, rid, item));
  }

  mergeRecord(uid, rid, item) {
    let ids = pictureIds(item);
    if (this.one("SELECT 1 FROM removed_records WHERE uid=? AND id=?", uid, rid)) invalid("这道题已被删除，无法保存旧的更改。");
    const old = this.get(uid, rid);
    const root = old && this.one("SELECT kind,due FROM record_intents WHERE uid=? AND rid=? AND eid=''", uid, rid);
    let changed = [];
    if (old) {
      copyPresent(item, old, ownedFields);
      const oldIds = pictureIds(old);
      ids = [...new Set([...oldIds, ...ids])];
      if (ids.length > 8) invalid("每道图片题最多保存 8 张原图。");
      if (Object.hasOwn(old, "imageIds") || Object.hasOwn(item, "imageIds") || ids.length > 1) item.imageIds = ids;
      copyPresent(item, old, ["question", "created", "imageId"]);
      if (old.recognizedQuestion && !item.recognizedQuestion) item.recognizedQuestion = old.recognizedQuestion;
      if (!same(oldIds, ids) || (old.recognizedQuestion || "") !== (item.recognizedQuestion || "")) {
        const previous = item.classification;
        delete item.classification;
        if (previous?.stageBasis === "confirmed") item.classification = {stage:previous.stage, grade:"", stageBasis:"confirmed"};
        this.sql.exec("INSERT INTO classification_jobs(uid,rid,due) VALUES(?,?,?) ON CONFLICT(uid,rid) DO UPDATE SET due=excluded.due,failures=0",
          uid, rid, Math.floor(Date.now()/1000));
        if (root?.kind !== "question") this.sql.exec("UPDATE record_intents SET kind='pending',due=0,failures=0 WHERE uid=? AND rid=? AND eid=''", uid, rid);
      }
      if ((old.knownUpdated || 0) > (item.knownUpdated || 0)) {
        item.known = old.known;
        item.knownUpdated = old.knownUpdated;
      }
      const events = new Map(old.events.map(e => [e.id, e]));
      const priorEvents = new Map(events);
      for (const event of item.events) {
        const prior = events.get(event.id);
        if (!prior && ["practice","grade"].includes(event.mode) && root?.kind !== "question") invalid("同类练习仅适用于已经收录的具体题目。");
        if (!prior && event.mode === "practice" && (event.practiceId || event.relatedPractice)) invalid("请返回原题生成同类题。");
        if (!prior && event.mode === "solve" && old.sourceConversationId) invalid("这道题使用原对话中的解答。");
        if (prior?.reply || (prior && same(event, prior))) continue;
        if (prior?.error && !event.reply && prior.recentRequestedAt && (event.recentRequestedAt || 0) <= prior.recentRequestedAt) continue;
        if (prior) {
          copyPresent(event, prior, immutableTurnFields);
          for (const key of practiceContextFields) delete event[key];
          copyPresent(event, prior, practiceContextFields);
          if ((prior.recentRequestedAt || 0) > (event.recentRequestedAt || 0)) event.recentRequestedAt = prior.recentRequestedAt;
        } else if (Object.hasOwn(event, "stepSource")) {
          const source = priorEvents.get(event.stepSource?.eventId);
          if (!source?.reply || source.error || event.mode !== "followup") delete event.stepSource;
        }
        if (!prior && event.mode === "grade" && !event.reveal) {
          const pid = event.practiceId;
          event.assisted = Boolean(pid) && old.events.some(turn => turn.reply && !turn.error &&
            ((turn.mode === "followup" && turn.relatedPractice === pid) || (requestsPracticeReference(turn) && turn.practiceId === pid)));
        }
        events.set(event.id, event);
        changed.push(event);
      }
      item.events = [...events.values()];
      if (same(old, item)) return false;
    } else {
      if (!item.batchSource) item.question = questionBody(item.question) || item.question;
      for (const event of item.events) {
        if (["practice","grade"].includes(event.mode) && !event.reply) invalid("同类练习仅适用于已经收录的具体题目。");
        if (event.mode === "practice" && (event.practiceId || event.relatedPractice)) invalid("请返回原题生成同类题。");
        delete event.stepSource;
      }
    }
    const linked = new Set(ids);
    for (const turn of item.events) for (const pid of pictureIds(turn)) linked.add(pid);
    for (const pid of linked) {
      if (!this.one("SELECT 1 FROM pictures WHERE uid=? AND id=?", uid, pid)) invalid("未找到这道题的原图，请重新上传。");
    }
    this.sql.exec("INSERT INTO records(uid,id,image_id,body) VALUES(?,?,?,?) ON CONFLICT(uid,id) DO UPDATE SET image_id=excluded.image_id,body=excluded.body",
      uid, rid, item.imageId ?? null, this.bodies.stored(uid,rid,JSON.stringify(item)));
    if(old) this.bodies.sweep(uid,rid);
    if (old && root?.kind === "question" && old.known !== item.known) this.onMastery?.(uid,rid,item.known);
    for (const pid of linked) this.sql.exec("INSERT OR IGNORE INTO record_pictures(uid,rid,pid) VALUES(?,?,?)", uid, rid, pid);
    if (old && (root.kind === "chat" || (root.kind === "pending" && (root.due === null || root.due === -1)))) {
      this.chatTurns(uid, item, root.due === -1 ? item.events : changed);
      this.sql.exec("UPDATE record_intents SET due=NULL WHERE uid=? AND rid=? AND eid='' AND due=-1", uid, rid);
    }
    return true;
  }

  practiceReference(uid, rid, eid, question) {
    return this.one(`SELECT p.reference_answer AS referenceAnswer,p.grading_criteria AS gradingCriteria
      FROM practice_references p JOIN records r ON r.uid=p.uid AND r.id=p.rid
      WHERE p.uid=? AND p.rid=? AND p.eid=? AND p.question=?`, uid, rid, eid, question);
  }

  applyReview(uid, item, turn, review) {
    if (turn.mode !== "grade" || !turn.practiceId || requestsPracticeReference(turn) ||
        !["question", "referenceAnswer", "gradingCriteria", "previousReferenceAnswer", "previousGradingCriteria"]
          .every(key => typeof review[key] === "string" && review[key].trim())) {
      throw new Error("复核结果和作答不匹配。");
    }
    const changed = this.sql.exec(`UPDATE practice_references SET reference_answer=?,grading_criteria=?
      WHERE uid=? AND rid=? AND eid=? AND question=? AND reference_answer=? AND grading_criteria=? RETURNING eid`,
      review.referenceAnswer, review.gradingCriteria, uid, item.id, turn.practiceId, review.question,
      review.previousReferenceAnswer, review.previousGradingCriteria).next().value;
    if (changed) {
      for (const event of item.events) {
        if (event.practiceId === turn.practiceId && requestsPracticeReference(event) &&
            event.reply?.answer === review.previousReferenceAnswer) event.reply.answer = review.referenceAnswer;
      }
    }
  }

  saveAnswer(uid, rid, eid, reply, error = "", reference = null, reviewedReference = null) {
    return this.storage.transactionSync(() => {
      const item = this.get(uid, rid);
      if (!item) return !!reply && this.keepDeletedSourceAnswer(uid, rid, {id:eid,reply});
      const turn = item.events.find(e => e.id === eid);
      if (!turn) return false;
      if (turn.reply) return true;
      if (reference) {
        if (turn.mode !== "practice" || reply?.answer !== reference.question ||
            !["question", "referenceAnswer", "gradingCriteria"].every(key => typeof reference[key] === "string" && reference[key].trim())) {
          throw new Error("练习和参考解不匹配。");
        }
        this.sql.exec("INSERT INTO practice_references(uid,rid,eid,question,reference_answer,grading_criteria) VALUES(?,?,?,?,?,?)",
          uid, rid, eid, reference.question, reference.referenceAnswer, reference.gradingCriteria);
      }
      if (reviewedReference && reply) this.applyReview(uid, item, turn, reviewedReference);
      if (reply) {
        turn.reply = reply;
        if (reply.recognizedQuestion && turn.mode === "solve") item.recognizedQuestion = reply.recognizedQuestion;
      }
      turn.error = error;
      if (turn.mode === "practice" || turn.mode === "grade" || turn.relatedPractice) this.updateBody(uid, item);
      else this.put(uid, rid, item);
      return true;
    });
  }

  setLabels(uid, rid, labels) {
    return this.storage.transactionSync(() => {
      const item = this.get(uid, rid);
      if (!item) return false;
      const previous = item.classification;
      if (previous?.stageBasis === "confirmed") {
        labels = confirmedLabels(labels, previous.stage);
      }
      item.classification=labels;
      this.updateBody(uid,item);
      return true;
    });
  }

  remove(uid, rid) {
    return this.storage.transactionSync(() => {
      const pics = this.sql.exec("SELECT pid FROM record_pictures WHERE uid=? AND rid=?", uid, rid).toArray();
      this.sql.exec("INSERT OR IGNORE INTO removed_records(uid,id) VALUES(?,?)", uid, rid);
      this.sql.exec("DELETE FROM records WHERE uid=? AND id=?", uid, rid);
      const children = this.sql.exec("SELECT id,body FROM records WHERE uid=? AND json_extract(body,'$.sourceConversationId')=?", uid, rid).toArray();
      for (const child of children) this.detachChild(uid, JSON.parse(this.bodies.text(uid,child.id,child.body)));
      for (const {pid} of pics) this.sql.exec("DELETE FROM pictures WHERE uid=? AND id=? AND NOT EXISTS " +
        "(SELECT 1 FROM record_pictures WHERE uid=? AND pid=?) AND NOT EXISTS " +
        "(SELECT 1 FROM study_batch_pictures WHERE uid=? AND pid=?)", uid, pid, uid, pid, uid, pid);
    });
  }

  trash(uid) {
    const rows = this.sql.exec("SELECT t.id,t.deleted_at AS deletedAt,json_extract(t.body,'$.created') AS created," +
      "substr(COALESCE(NULLIF(trim(json_extract(t.body,'$.recognizedQuestion')),''),trim(json_extract(t.body,'$.question'))),1,180) AS question," +
      "json_extract(t.body,'$.known') AS known,json_extract(t.body,'$.classification.subject') AS subject," +
      "(SELECT json_extract(j.value,'$[1]') FROM json_each(t.intents) j WHERE json_extract(j.value,'$[0]')='') AS kind," +
      "(SELECT count(*) FROM trashed_links l WHERE l.uid=t.uid AND l.rid=t.id) AS imageCount " +
      "FROM trashed_records t WHERE t.uid=? ORDER BY t.deleted_at DESC,t.rowid DESC", uid);
    return [...rows].map(({id,deletedAt,created,question,known,subject,kind,imageCount}) => ({
      id, deletedAt, created, imageCount, known:!!known, question:question || (imageCount ? "图片提问" : "未命名提问"),
      notebookKind:kind || "pending", subject:kind === "question" ? subject || "" : "",
    }));
  }

  reconnect(uid, parent, event) {
    if (!event.reply) {
      const answer = this.derivedAnswer(uid, parent.id, event.id);
      if (answer) {
        Object.assign(event, {reply:answer, error:""});
        this.updateBody(uid, parent);
      }
    }
    this.linkQuestion(uid, parent, event);
  }

  restore(uid, rid) {
    return this.storage.transactionSync(() => {
      const row = this.one("SELECT image_id,body,intents,classification_job FROM trashed_records WHERE uid=? AND id=?", uid, rid);
      if (!row) return !!this.one("SELECT 1 FROM records WHERE uid=? AND id=?", uid, rid);
      this.sql.exec("INSERT OR IGNORE INTO pictures(uid,id,jpeg) SELECT p.uid,p.pid,p.jpeg FROM trashed_links l " +
        "JOIN trashed_pictures p ON p.uid=l.uid AND p.pid=l.pid WHERE l.uid=? AND l.rid=?", uid, rid);
      this.sql.exec("DELETE FROM removed_records WHERE uid=? AND id=?", uid, rid);
      this.sql.exec("INSERT INTO records(uid,id,image_id,body) VALUES(?,?,?,?)", uid, rid, row.image_id, row.body);
      this.sql.exec("INSERT INTO record_pictures(uid,rid,pid) SELECT uid,rid,pid FROM trashed_links WHERE uid=? AND rid=?", uid, rid);
      const decisions = JSON.parse(row.intents);
      for (const [eid,kind,due,failures] of decisions) this.sql.exec("INSERT INTO record_intents(uid,rid,eid,kind,due,failures) VALUES(?,?,?,?,?,?) " +
        "ON CONFLICT(uid,rid,eid) DO UPDATE SET kind=excluded.kind,due=excluded.due,failures=excluded.failures", uid, rid, eid, kind, due, failures);
      if (row.classification_job === null) this.sql.exec("DELETE FROM classification_jobs WHERE uid=? AND rid=?", uid, rid);
      else this.sql.exec("UPDATE classification_jobs SET due=?,failures=? WHERE uid=? AND rid=?", ...JSON.parse(row.classification_job), uid, rid);
      const item = JSON.parse(this.bodies.text(uid,rid,row.body));
      if (item.sourceConversationId) {
        const parent = this.get(uid, item.sourceConversationId);
        const turn = parent?.events.find(e => e.id === item.sourceEventId);
        if (turn) this.reconnect(uid, parent, turn);
        else if (item.sourceReplyPending) this.detachChild(uid, item);
      } else {
        const linked = new Set(decisions.filter(([eid,kind]) => eid && kind === "question").map(([eid]) => eid));
        for (const event of item.events) if (linked.has(event.id)) this.reconnect(uid, item, event);
      }
      this.sql.exec("DELETE FROM trashed_records WHERE uid=? AND id=?", uid, rid);
      this.bodies.sweep(uid,rid);
      return true;
    });
  }

  picture(uid, pid) {
    const row = this.one("SELECT jpeg FROM pictures WHERE uid=? AND id=?", uid, pid);
    return row ? new Uint8Array(row.jpeg) : null;
  }

  putPicture(uid, pid, jpeg) {
    if (!(jpeg instanceof Uint8Array) || jpeg.length > 1_100_000 || jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg[2] !== 255)
      invalid("请选择不超过 1.1 MB 的 JPEG 题图。");
    return this.storage.transactionSync(() => {
      const binary = jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset+jpeg.byteLength);
      const existing = this.one("SELECT jpeg=? AS identical FROM pictures WHERE uid=? AND id=?", binary, uid, pid);
      if (existing) {
        if (!existing.identical) invalid("题图编号已被使用，请重新选图。");
        return false;
      }
      if (this.one("SELECT 1 FROM trashed_pictures WHERE uid=? AND pid=? AND jpeg<>?", uid, pid, binary)) invalid("题图编号已被使用，请重新选图。");
      this.sql.exec("INSERT INTO pictures(uid,id,jpeg) VALUES(?,?,?)", uid, pid, binary);
      return true;
    });
  }

  removePicture(uid, pid) {
    return this.storage.transactionSync(() => {
      if (this.one("SELECT 1 FROM study_batch_pictures WHERE uid=? AND pid=? LIMIT 1",uid,pid)) invalid("这张图片已保存到考卷或作业。");
      if (this.one("SELECT 1 FROM record_pictures WHERE uid=? AND pid=? LIMIT 1", uid, pid)) invalid("题图已存入错题本，不能作为临时图片删除。");
      this.sql.exec("DELETE FROM pictures WHERE uid=? AND id=?", uid, pid);
    });
  }
}
