import { initVoice } from "./voice.js";
import {questionBody} from './question-body.js';
import {sourceName,sourceViewer,transcriptionLabel} from './question-source.js';
import { conversationTitle, readableEquation, readingExcerpt } from "./question-title.js";
import { openPhotoDraft } from "./photo-drafts.js";
import { openRecordSaves } from "./record-saves.js";
import { examples } from "./examples.js";
import { asDataURL, preparePicture, preparePictureBatch, putPicture, readPicture, removePicture } from "./pictures.js";
import { followSendButton } from "./ui-controls.js";
import { fetchPrivate, replyDraftPrefix, studyViewKey, tabHasUser, tabUserCycle } from "./session-data.js";
import { beginLoading, loadModule, loadStylesheet } from "./loading.js";
import { operationFeedback } from "./operation-feedback.js";

const MAX_TEXT = 8000;
const RECENT_PAGE = 15;
const ANSWER_TIMEOUT = 960000;
const questionShortcuts = [
  { key: "approach", label: "思路详解", message: "第一次看到这道题，我该从哪里入手？请结合题目要我做的事，指出关键信息或用得上的知识，讲清它为什么有用、我可以怎样用它作答。如果材料不够，请说清目前能判断什么、还缺什么。" },
  { key: "alternative", label: "换个思路", message: "我想换个角度理解这道题。如果答案是确定的，请换一种讲法，可以用一个贴切的例子把难点讲明白。如果有其他合理的理解或做法，请选一种，说明它和刚才的回答有什么不同、依据是什么。" },
  { key: "pitfall", label: "易错提醒", message: "交答案前，我最该检查哪一点？请结合原题，挑一个容易漏看或弄混、会影响作答的地方，说清它会造成什么偏差，再给我一个自己就能用的检查方法。" },
];
const studyIcon = name => `<svg class="icon" aria-hidden="true"><use href="#${name}"/></svg>`;
const isQuestion = item => item?.notebookKind === "question";
const hasSolution = item => item.events.some(turn => turn.mode === "solve" && turn.reply);
const inBook = item => isQuestion(item) && !item.batchSource?.excluded;
const savedStatus = item => studyIcon("check-icon") + (inBook(item) ? "已存入错题本" :
  item.batchSource?.excluded ? "已退出错题本 · 学习记录已保留" : "对话已保存");
const escape = value => String(value ?? "").replace(/[&<>"']/g, char => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]
));
const pictureIds = item => Array.isArray(item.imageIds) ? item.imageIds : item.imageId ? [item.imageId] : [];
const starterFor = item => !pictureIds(item).length && examples.find(example => example.question === item.question);
const titleFor = item => questionBody((item.batchSource ? item.question : item.recognizedQuestion || item.question) || "", item.batchSource?.number) || "图片题";
// Preserve readable prose during an offline renderer load. Code and escaped literal
// stars stay literal, while closed emphasis and math delimiters lose their markup.
export function fallbackAnswer(text) {
  const parts = /```[^\n]*\n([\s\S]*?)(?:```|$)|`([^`\n]+)`|\\(\*)|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$(?!\s)([^$\n]+?)\$(?!\d)|\*\*([^*\n]+?)\*\*/g;
  let html = '', end = 0;
  for (const match of text.matchAll(parts)) {
    html += escape(text.slice(end, match.index));
    const [,fence,code,literal,dollarBlock,texBlock,texInline,dollarInline,strong] = match;
    const math = dollarBlock ?? texBlock ?? texInline ?? dollarInline;
    if (fence !== undefined || code !== undefined) html += `<code>${escape(fence ?? code)}</code>`;
    else if (literal !== undefined) html += escape(literal);
    else if (math !== undefined) html += escape(readableEquation(math));
    else if (strong === strong.trim() || /\p{L}/u.test(strong)) html += '<strong>' + escape(strong.trim()) + '</strong>';
    else html += escape(match[0]);
    end = match.index + match[0].length;
  }
  html += escape(text.slice(end));
  return '<p data-pending-format>' + html.replace(/\n(?:[ \t]*\n)+/g, '<br><br>').replace(/\n/g,'<br>') + '</p>';
}

export const canPreparePractice = item => isQuestion(item) &&
  Boolean(item.recognizedQuestion?.trim() || item.question?.trim() || pictureIds(item).length);
const newId = () => crypto.randomUUID();
export const practiceOf = turn => turn.mode === "practice" ? turn.id : turn.practiceId || turn.relatedPractice || null;
const laneOf = turn => turn.mode === "practice" ? "prepare" : practiceOf(turn) || "original";
function chineseNumber(n, leading = true) {
  if (n < 10) return "零一二三四五六七八九"[n];
  for (const [base, unit] of [[100000000,"亿"],[10000,"万"],[1000,"千"],[100,"百"],[10,"十"]]) {
    if (n < base) continue;
    const head = Math.floor(n / base), rest = n % base;
    const prefix = base === 10 && head === 1 && leading ? "" : chineseNumber(head, leading);
    return prefix + unit + (rest ? (rest < base / 10 ? "零" : "") + chineseNumber(rest, false) : "");
  }
}
export const practiceLabel = ordinal => "同类题" + chineseNumber(ordinal);
export async function nextPracticeId(recordId, predecessor = "") {
  // Tabs preparing the same next exercise must address the same server job.
  const seed = new TextEncoder().encode(["huihui.practice", recordId, predecessor].join("/"));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", seed)).slice(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2,"0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}
const verdictLabels = new Map([["correct","答对了"],["partial","部分正确"],["wrong","还没答对"],["uncertain","需要补充"]]);

// Keep upstream payloads and private practice material out of the student UI.
export function practiceFailure(error) {
  if (/格式|返回的回答不完整|参考解答不完整|结构化/.test(error)) {
    return "模型没有按要求给出完整练习。请联系部署者检查模型的 JSON 输出能力。";
  }
  if (/重复|只换了/.test(error)) return "新练习和原题太相似，请重试换一道。";
  if (/凭据|访问权限|登录/.test(error)) return "模型暂不可用，请联系部署者检查登录和访问权限。";
  if (/额度|限流|过于频繁/.test(error)) return "模型服务限流或额度不足，请稍后再试。";
  if (/离线/.test(error)) return "生成练习需要模型服务，启用后请刷新重试。";
  return "同类题尚未生成，可以重试。";
}

export function practiceFeedback(event) {
  const verdict = event.reply?.verdict;
  if (event.reveal || !verdictLabels.has(verdict)) return {title:event.reveal ? "参考解答" : "批改反馈"};
  const title = verdictLabels.get(verdict);
  if (verdict !== "correct") return {title, retry:verdict === "uncertain" ? "补充作答" : "再试一次"};
  return event.assisted ? {title:"答对了 · 已看提示或解答"} : {title, mastery:event.assisted === false};
}

const fullAnswer = reply => [reply.answer, ...reply.steps, reply.tip].filter(Boolean).join("\n");
const liveMessage = {
  solve: "正在思考…", followup: "正在整理回答…", practice: "正在出一道同类题…", grade: "正在核对你的答案…"
};
const reconnecting = "正在重新连接…";
export function pendingMessage(receipt, event) {
  if (receipt.retrying) return "已保留这次请求，正在自动重试…";
  if (Number.isSafeInteger(receipt.queuePosition) && receipt.queuePosition > 0) return "已排队，第 " + receipt.queuePosition + " 位";
  if (receipt.phase === "queued") return "已接收，正在排队…";
  if (receipt.phase === "running" || receipt.delta) return event.reveal ? "正在打开参考解答…" : liveMessage[event.mode];
  return "已接收，等待进度更新…";
}
export function requestTime(action, retryDelivery = false) {
  const previous = action.recentRequestedAt || 0;
  if (previous && !action.error && !retryDelivery) return previous;
  // The first turn is stamped by the server. A slower phone must still advance
  // the timestamp on a retry, while reconnecting keeps the original receipt.
  return Math.max(Date.now(), previous + 1);
}
export function queuedTurnIds(item,submissions) {
  const ids=[];
  for (const [id,entry] of submissions) {
    if (entry.recordId!==item.id) continue;
    const turn=item.events.find(event=>event.id===id);
    if (turn && !turn.reply && !turn.error && turn.recentRequestedAt>0 &&
        turn.recentRequestedAt===entry.action.recentRequestedAt) ids.push(id);
  }
  return ids.join(",");
}
export async function saveRecordTurns(userId,id,snapshot,report) {
  const ids=snapshot.enqueue ? snapshot.enqueue.split(",") : [];
  const path="/api/records/"+encodeURIComponent(id);
  // One snapshot can contain offline requests from several practice threads.
  // A single admission transaction accepts at most six explicitly requested turns.
  for (let start=0; ; start+=6) {
    const batch=ids.slice(start,start+6);
    const headers={"Content-Type":"application/json","X-Notebook-User":userId,"X-Huihui-Save-Id":snapshot.saveId};
    if (batch.length) headers["X-Huihui-Enqueue"]=batch.join(",");
    if (snapshot.retried) headers["X-Huihui-Save-Retried"]="1";
    const result=await requestJSON(path,{method:"PUT",headers,body:snapshot.body},ANSWER_TIMEOUT,{
      onQueueWait:message=>report(message,batch),
      onReconnect:message=>{
        snapshot.retried=true;
        headers["X-Huihui-Save-Retried"]="1";
        report(message,batch);
      }
    });
    if (!result.response.ok || result.data.ok!==true || start+6>=ids.length) return result;
  }
}
const oldDeliveryErrors = new Set(["连接中断，请检查本地服务后重试。", "等待回答超时了，请重试。", "收到的解答不完整，请重试。"]);
class TutorIssue extends Error {}

function formatDate(value) {
  return new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" }).format(value);
}

function historyFor(item, action) {
  const turns = [];
  for (const event of item.events) {
    if (event.id === action.id) break;
    if (!event.reply) continue;
    if (event.message) turns.push({ role: "user", text: event.message });
    const prefix = event.mode === "practice" ? "同类练习：" : "";
    turns.push({ role: "assistant", text: prefix + fullAnswer(event.reply) });
  }
  return turns;
}

export function tutorRequest(item, action) {
  const payload = { mode:action.mode, recordId:item.id, eventId:action.id };
  if (action.mode !== "grade" && action.mode !== "practice" && !action.relatedPractice) {
    payload.question = [item.recognizedQuestion, item.question].filter(Boolean).join("\n");
    payload.history = historyFor(item, action);
    payload.message = action.message || "";
  }
  return payload;
}

// These endpoints identify the saved event or submission in the request, so
// replaying a lost acknowledgement will rejoin the same work.
export async function requestJSON(url, options, budget = ANSWER_TIMEOUT, {queueBudget = budget, onQueueWait, onReconnect} = {}) {
  let until = Date.now() + budget;
  let queueUntil = null;
  const learningPost = options.method === "POST" && ["/api/questions", "/api/tutor"].includes(url);
  const queuedSave = options.method==="PUT" && url.startsWith("/api/records/") && Boolean(options.headers["X-Huihui-Enqueue"]);
  let delay = 500;
  while (true) {
    try {
      const response = await fetchPrivate(url, {...options, signal:AbortSignal.timeout(Math.min(30_000, Math.max(1,until-Date.now())))});
      if (![500,502,503,504,520,521,522,523,524].includes(response.status)) {
        const data = response.ok ? await response.json() : await response.json().catch(() => ({error:"服务器未接受这次请求。"}));
        if (response.status !== 429 || !(learningPost || queuedSave) || data.code !== "queue_full") return {response, data};
        const accepted=data.saved===true;
        if (!accepted && !((queuedSave || url==="/api/questions") && data.saved===false)) return {response,data};
        if (accepted) {
          queueUntil ??= Date.now() + queueBudget;
          until = queueUntil;
        }
        const seconds = Number(response.headers.get("Retry-After"));
        delay = Math.max(delay, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 2000);
        if (Date.now() + delay >= until) return {response, data:{...data,error:accepted?"题目已保存，队列仍满，稍后可再试。":"暂未提交成功，草稿已保留，请稍后再发。"}};
        onQueueWait?.(accepted?"题目已保存，正在等待空位，稍后会自动开始。":"正在等待提交，有空位后会自动再试。");
      } else {
        onReconnect?.(reconnecting);
        if (response.status === 503 && options.headers["X-Huihui-Save-Id"]) {
          const seconds = Number(response.headers.get("Retry-After"));
          if (seconds > 0 && Number.isFinite(seconds)) delay = Math.max(delay, Math.min(120000, seconds * 1000));
        }
      }
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof SyntaxError || error.name === "TimeoutError")) throw error;
      onReconnect?.(reconnecting);
    }
    if (Date.now() + delay >= until) throw new Error("暂时无法确认服务器回执，已保留这次提问。");
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!tabHasUser(options.headers["X-Notebook-User"])) throw new TutorIssue("请重新登录后继续。");
    delay = Math.min(queueUntil ? 16000 : 4000,delay*2);
  }
}

async function modelReply(item, action, userId, onPreview, onQueue) {
  const payload = tutorRequest(item, action);

  const headers = { "X-Notebook-User": userId };
  const submit = () => requestJSON("/api/tutor", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-Notebook-Progress": "1" },
    body: JSON.stringify(payload)
  }, ANSWER_TIMEOUT, {onQueueWait:onQueue, onReconnect:onQueue});
  let {response, data} = await submit();
  let resumed = false;
  let progressive = data.delivery === "progress";
  let cursor = "0";
  let delay = progressive ? 0 : 1000;
  const statusUrl = "/api/tutor/" + encodeURIComponent(item.id) + "/" + encodeURIComponent(action.id);
  let observationEnds = Date.now() + 2 * ANSWER_TIMEOUT;
  if (response.status === 202 || data.state === "pending") onQueue(pendingMessage(data,action));
  while (response.status === 202 || data.state === "pending") {
    if (Date.now() >= observationEnds) throw new Error("等待状态确认超时，后台题目仍可重新查看。");
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    ({response, data} = await requestJSON(statusUrl, {
      headers: { ...headers, "X-Notebook-Progress":"1", ...(progressive && {"X-Notebook-Cursor":cursor}) }, cache: "no-store"
    }, Math.min(ANSWER_TIMEOUT, observationEnds - Date.now()), {onReconnect:onQueue}));
    if (!response.ok) break;
    if (data.state === "pending") {
      if (data.retrying && cursor !== "0") { onPreview("", true); cursor = "0"; }
      observationEnds = Date.now() + 2 * ANSWER_TIMEOUT;
      onQueue(pendingMessage(data,action));
      if (progressive && typeof data.cursor === "string") {
        if (data.delta || data.reset) onPreview(data.delta || "", data.reset);
        cursor = data.cursor;
        // Batch adjacent tokens on fast links. A quiet long poll wakes on the first change.
        delay = data.delta ? 140 : 0;
      } else {
        delay = Math.min(3000, Math.max(1000, delay + 500));
      }
    }
    if (data.state === "done") { data = data.reply; break; }
    if (data.state === "failed") throw new TutorIssue(data.error || "暂时无法取回答案。");
    if (data.state === "interrupted") {
      if (resumed) throw new TutorIssue("服务已重新启动，题目已保存，请重试。");
      resumed = true;
      onPreview("", true);
      cursor = "0";
      ({response, data} = await submit());
      progressive = data.delivery === "progress";
      delay = progressive ? 0 : 1000;
    }
  }
  if (!response.ok) throw new TutorIssue(data.error || "解题服务暂时无法连接。");
  if (typeof data.answer !== "string" || !data.answer.trim()
    || !Array.isArray(data.steps) || !data.steps.every(step => typeof step === "string")
    || typeof data.tip !== "string") throw new Error("收到的解答不完整，请重试。");
  const reply = { answer: data.answer, steps: data.steps, tip: data.tip };
  if (action.mode === "grade" && !action.reveal && verdictLabels.has(data.verdict)) reply.verdict = data.verdict;
  if (pictureIds(item).length && typeof data.recognizedQuestion === "string") reply.recognizedQuestion = data.recognizedQuestion.trim();
  return reply;
}

export function pendingDelivery(event, issue, job, now = Date.now()) {
  if (event.reply || event.error || !event.recentRequestedAt) return false;
  if (issue) return issue.until > now;
  return job?.state === "pending" || (now - event.recentRequestedAt < ANSWER_TIMEOUT &&
    job?.state !== "failed" && !(job?.state === "interrupted" && job.next === Infinity));
}

export function updatePracticeLinks(entry, html, detail, recordId, feedback) {
  const focused = entry.ownerDocument.activeElement;
  const restoreFocus = entry.contains(focused);
  entry.innerHTML = html;
  if (restoreFocus) {
    const selector = focused.dataset.openPractice ? `[data-open-practice="${CSS.escape(focused.dataset.openPractice)}"]` : "[data-new-practice]";
    const target = entry.querySelector(selector);
    const list = target?.closest?.(".practice-history");
    if (list) list.open = true;
    target?.focus({preventScroll:true});
  }
  if (feedback && entry.querySelector("[data-practice-error]")) feedback.observe(detail, recordId);
}

export function initStudy({ home, detail, book, trash, onNavigate, onCount, userId, loadStyles, takePageWait,
  suspended = false, operationFeedbackEnabled = false, modelOffline = () => false, isCurrentSession = () => true }) {
  const records = new Map();
  const running = new Map();
  const queueMessages = new Map();
  const partialAnswers = new Map();
  const deliveryIssues = new Map();
  let recoveryTimer;
  let classificationTimer;
  let classificationDelay = 800;
  let leaving = false;
  const feedback = operationFeedbackEnabled ? operationFeedback(userId,
    () => !leaving && isCurrentSession() && tabHasUser(userId)) : null;
  let waitClock = null;
  const drafts = new Map();
  const previews = new Map();
  const mountSource=sourceViewer(userId,async id=>{
    let request=previews.get(id);
    if (!request) {request=readOriginalPicture(id);previews.set(id,request);}
    try {
      const url=await request;
      if (tabHasUser(userId) && previews.get(id)===request) previews.set(id,url);
      return url;
    } catch(error) {
      if (previews.get(id)===request) previews.delete(id);
      throw error;
    }
  });
  const photoDrafts = new Map();
  const citations = new Map();
  let followEdit;
  let pickingStep = null;
  let current = null;
  let view = "home";
  let review = null;
  let renderedRoute = null;
  const voice = initVoice({
    userId, detail, stepText, isCurrent: () => !leaving && isCurrentSession() && tabHasUser(userId),
    record: () => view === "detail" && !review && !suspended && records.get(current),
    selected: () => citations.get(current)?.step,
    saveNotes(id, answer) {
      const item = records.get(id);
      if (!item || current !== id || deleting.has(id) || item.summaryOnly || !isQuestion(item)) return false;
      const note = {id:newId(), created:Date.now(), mode:"followup", message:"通话要点",
        reply:{answer, steps:[], tip:""}};
      item.events.push(note);
      void save(item, note);
      renderDetail(item);
      moveToEvent(note.id);
      return true;
    }
  });
  const positions = new Map();
  let originalPictures;
  let composing = false;
  let deferredDetail = false;
  let confirmRemoval = null;
  let removalError = "";
  const correcting = new Set(), correctionMessages = new Map();
  let missingRoute = false;
  let waitingForRecord = false;
  let savedPracticeChoice;
  let recordsReady = false;
  let recordsEtag = null;
  let stylesReady = !loadStyles;
  let styleLoadFailed = false;
  let styleRequest;
  let pendingPage;
  let deferredView = false;
  let skipRememberPosition = false;
  let bookFilters = {};
  const saves = new Map();
  const deleting = new Set();
  const localChanges = new Map();
  let sequence = 0;
  let refreshing;
  let syncError = "";
  if (!userId) throw new Error("请先登录，再打开错题本。");
  const viewKey = studyViewKey(userId);
  const draftPrefix = replyDraftPrefix(userId);
  const recordSaves = openRecordSaves(userId);
  const restoreSaves = new Set(recordSaves.ids());
  let saveRecoveryTimer;
  let saveRecoveryDelay = 1000;

  function scheduleSaveRecovery() {
    if (saveRecoveryTimer || leaving || document.hidden || !tabHasUser(userId)) return;
    saveRecoveryTimer = window.setTimeout(() => {
      saveRecoveryTimer = null;
      if (leaving || document.hidden || !tabHasUser(userId)) return;
      if (restoreSaves.size) void refresh();
      for (const [id, state] of saves) {
        if (!state.writing && state.pending && !state.rejected) void flush(id, state);
      }
    }, saveRecoveryDelay);
    saveRecoveryDelay = Math.min(30_000, saveRecoveryDelay * 2);
  }

  const outboxKey = draftPrefix + "submitted-turns";
  let outbox = new Map();
  try { outbox = new Map(JSON.parse(sessionStorage.getItem(outboxKey) || "[]")); } catch {}

  function persistOutbox() {
    if (!tabHasUser(userId)) return;
    try {
      if (outbox.size) sessionStorage.setItem(outboxKey, JSON.stringify([...outbox]));
      else sessionStorage.removeItem(outboxKey);
    } catch { /* The open tab continues its durable HTTP submission when storage is restricted. */ }
  }

  function recoverSubmissions() {
    for (const [eventId, {recordId, action}] of outbox) {
      const item = records.get(recordId);
      if (!item || running.has(eventId) || deleting.has(recordId) ||
          (deliveryIssues.has(eventId) && !recovering(eventId))) continue;
      const saved = item.events.find(turn => turn.id === eventId);
      if (saved?.reply || saved?.error) {
        outbox.delete(eventId);
        persistOutbox();
      } else {
        if (saved && modelOffline()) continue;
        if (!saved) item.events.push(action);
        void execute(recordId,eventId,{resumeSaved:true});
      }
    }
  }

  function readDraft(key) {
    if (drafts.has(key)) return drafts.get(key);
    try { return sessionStorage.getItem(draftPrefix + key) || ""; }
    catch { return ""; }
  }

  function writeDraft(key, value) {
    if (!tabHasUser(userId)) return;
    if (value) drafts.set(key, value);
    else drafts.delete(key);
    try {
      if (value) sessionStorage.setItem(draftPrefix + key, value);
      else sessionStorage.removeItem(draftPrefix + key);
    } catch { /* Keep editing in memory if this browser cannot store the draft. */ }
  }

  let formatter;
  let loadingFormat;
  const formatted = new WeakMap();
  let formatFailed = false;
  function needsFormatting(text) {
    return /[#$`*_~<>[\\&|]|^(?: {4}|\s*[-+=>]|\s*\d+[.)]\s)|[AＡ][.．]|^.{1,6}[：:]/m.test(text)
      || (text.length > 60 && text.includes("\n"));
  }

  function loadFormatter() {
    loadingFormat = loadModule(new URL("./render.js", import.meta.url)).then(module => {
      formatter = module.renderAnswer;
    }).catch(() => { formatFailed = true; }).finally(() => {
      loadingFormat = null;
      if (!leaving && !suspended && view === "detail" && records.has(current) && detail.querySelector("[data-pending-format]")) {
        const retry = document.activeElement?.closest("[data-retry-format]");
        const parent = retry?.closest("[data-turn]");
        renderDetail(records.get(current));
        if (formatter && retry && !retry.isConnected) {
          const turn = parent && detail.querySelector('[data-turn="' + CSS.escape(parent.dataset.turn) + '"]');
          const heading = (turn || detail).querySelector("h2,h1");
          if (heading) { heading.tabIndex = -1; heading.focus({preventScroll:true}); }
        }
      }
    });
  }

  function displayText(text, partial = false, options = {}) {
    if (!options.graded && !needsFormatting(text)) return text.split(/\n(?:[ \t]*\n)+/).map(line => `<p>${escape(line).replace(/\r?\n/g,"<br>")}</p>`).join("");
    if (formatter) return formatter(text, partial, options);
    if (!loadingFormat && !formatFailed) loadFormatter();
    return fallbackAnswer(text);
  }

  const previewBlocks = new WeakMap();
  function updatePreview(preview, html) {
    // Reuse complete paragraphs and their typeset math as the next chunk arrives.
    const next = document.createElement("template");
    next.innerHTML = html;
    const prior = previewBlocks.get(preview) || [];
    const blocks = Array.from(next.content.childNodes, node => node.outerHTML || node.textContent);
    let stable = 0;
    while (stable < prior.length && prior[stable] === blocks[stable]) {
      next.content.firstChild.remove();
      stable++;
    }
    while (preview.childNodes.length > stable) preview.lastChild.remove();
    preview.append(next.content);
    previewBlocks.set(preview, blocks);
  }

  function markup(reply, graded = false) {
    if (formatted.has(reply)) return formatted.get(reply);
    const text = fullAnswer(reply);
    const html = displayText(text, false, {graded});
    if (formatter || (!graded && !needsFormatting(text))) formatted.set(reply, html);
    return html;
  }

  function explanation(event, graded = false) {
    return `<div class="study-prose" data-explanation="${escape(event.id)}">${markup(event.reply, graded)}</div>`;
  }

  function stepText(block) {
    const copy = block.cloneNode(true);
    copy.querySelectorAll("button,[data-reading-label]").forEach(node => node.remove());
    for (const part of copy.querySelectorAll(".grading-note, p + p")) part.before("\n\n");
    for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
    for (const math of copy.querySelectorAll(".math-source[data-tex]")) {
      math.replaceWith(`\\(${math.dataset.tex}\\)` + (math.querySelector("[data-stop]")?.textContent || ""));
    }
    for (const math of copy.querySelectorAll(".katex")) {
      const tex = math.querySelector("annotation")?.textContent;
      if (tex) math.replaceWith(tex);
    }
    return copy.textContent.trim();
  }

  function sourceQuote(reply, step) {
    const raw = fullAnswer(reply);
    if (raw.includes(step)) return step;
    if (!formatter) return null;
    // A rendered paragraph can omit Markdown delimiters and show TeX as typeset math.
    // Keep the exact underlying text so the server can verify it against the saved reply.
    const probe = document.createElement("template");
    const chunks = raw.split(/\n[ \t]*\n/);
    // A printed step and its display equation can occupy several source lines.
    const pieces = chunks.flatMap(chunk => chunk.split(/\n(?=(?:\*\*)?(?:第[一二三四五六七八九十\d]{1,3}步|解法[一二三\d]?|结论|易错点)[：:])/));
    for (const chunk of new Set([...pieces, ...chunks, ...raw.split("\n")])) {
      const quote = chunk.trim();
      if (!quote) continue;
      probe.innerHTML = formatter(quote);
      if (stepText(probe.content) === step) return quote;
    }
    return null;
  }

  const loadingRecords = new WeakMap();
  function loadRecord(item) {
    if (!item?.summaryOnly) return Promise.resolve(item);
    if (!loadingRecords.has(item)) {
      const request = fetchRecords(null,item.id).then(batch => {
        const full = batch?.items.find(row => row.id === item.id && !row.summaryOnly);
        if (leaving || !tabHasUser(userId) || !full) throw new Error("这道题暂时无法读取，请重新加载。");
        if (records.get(item.id) !== item) return loadRecord(records.get(item.id));
        records.set(item.id,full);
        return full;
      }).finally(() => loadingRecords.delete(item));
      loadingRecords.set(item,request);
    }
    return loadingRecords.get(item);
  }

  async function fetchRecords(etag, single = null) {
    const headers = { "X-Notebook-User": userId };
    if (single) headers["X-Notebook-Item"] = single;
    else if (!restoreSaves.size && !outbox.size && !saves.size && !running.size) {
      headers["X-Notebook-List"] = "summary";
      if (current) headers["X-Notebook-Focus"] = current;
    }
    if (etag) headers["If-None-Match"] = etag;
    const response = await fetchPrivate("/api/records", { headers });
    if (etag && response.status === 304) return null;
    if (response.status === 401 || response.status === 403) {
      throw new Error("登录状态已经变化。");
    }
    if (!response.ok) throw Object.assign(new Error("错题本暂时无法读取，请重试。"), {temporary:response.status >= 500});
    const data = await response.json();
    if (!Array.isArray(data.records)) throw new Error("错题本读取失败，请重试。");
    const items = data.records.filter(item => item && typeof item.id === "string" && typeof item.question === "string"
        && Number.isFinite(item.created) && Array.isArray(item.events));
    if (data.base && (data.base !== etag || !Array.isArray(data.removed))) throw new Error("学习记录已更新，请重新加载。");
    return { items, removed:data.base ? data.removed : null, etag:response.headers.get("ETag") };
  }

  function recovering(id) {
    return (deliveryIssues.get(id)?.until || 0) > Date.now();
  }

  function activeMessage(event,itemId=current) {
    return queueMessages.get(event.id) || (recovering(event.id) ? reconnecting :
      observedJobs.get(itemId+"/"+event.id+"/"+event.recentRequestedAt)?.message || "");
  }

  function setMessage(item, event, message) {
    if (leaving || !running.has(event.id) || (queueMessages.get(event.id) || "") === message) return;
    queueMessages.set(event.id, message);
    renderActivity(item, event);
  }

  function scheduleRecovery() {
    if (leaving || document.hidden) return;
    const now = Date.now();
    let next = Infinity, expired = false;
    for (const issue of deliveryIssues.values()) {
      if (issue.until > now) next = Math.min(next, issue.until - now);
      else if (issue.until) { issue.until = 0; expired = true; }
    }
    if (expired) render();
    if (recoveryTimer || !Number.isFinite(next)) return;
    recoveryTimer = window.setTimeout(() => {
      recoveryTimer = null;
      if (document.hidden || leaving) return;
      // Arm the expiry redraw even if the network read is still outstanding.
      scheduleRecovery();
      void refresh();
    }, Math.min(4000, next));
  }

  function refresh() {
    if (!refreshing) {
      const retry = syncError && (!recordsReady || waitingForRecord);
      if (retry) syncError = "";
      refreshing = syncRecords().finally(() => { refreshing = null; });
      if (retry) render();
    }
    return refreshing;
  }

  async function syncRecords() {
    const started = sequence;
    const skip = new Set([...saves.keys(), ...deleting]);
    for (const item of records.values()) {
      if (item.events.some(event => running.has(event.id))) skip.add(item.id);
    }
    const previousError = syncError;
    let changed = false;
    try {
      const batch = await fetchRecords(recordsEtag);
      if (leaving || !tabHasUser(userId)) return;
      changed = !recordsReady;
      recordsReady = true;
      if (batch) {
        const incoming = new Map(batch.items.map(item => [item.id, item]));
        // The list may have been requested before the student opened this
        // conversation. Refresh its body in place, keeping the draft focused.
        if (view === "detail" && incoming.get(current)?.summaryOnly) {
          const id = current;
          const full = (await fetchRecords(null,id)).items.find(item => item.id === id && !item.summaryOnly);
          if (leaving || !tabHasUser(userId)) return;
          if (full) incoming.set(id,full);
          else incoming.delete(id);
        }
        recordsEtag = batch.etag;
        for (const id of restoreSaves) {
          restoreSaves.delete(id);
          if (saves.has(id)) continue;
          const item = incoming.get(id);
          if (item && recordSaves.apply(item)) {
            records.set(id, item);
            changed = true;
            queueSnapshot(item, true, true);
          } else recordSaves.forget(id);
        }
        for (const id of new Set([...incoming.keys(), ...(batch.removed ?? records.keys())])) {
          const item = incoming.get(id);
          if (skip.has(id) || (localChanges.get(id) || 0) > started) {
            if (item?.summaryOnly) { recordsEtag = null; continue; }
            // The server can finish while a resumed request still awaits its HTTP response.
            const local = records.get(id);
            if (local && item && local.notebookKind !== item.notebookKind) {
              local.notebookKind = item.notebookKind;
              changed = true;
            }
            if (local && item && Boolean(local.intentPending) !== Boolean(item.intentPending)) {
              local.intentPending = Boolean(item.intentPending);
              changed = true;
            }
            if (local && item) {
              for (const key of ["classification", "confirmableTurns", "batchSource"]) {
                if (JSON.stringify(local[key]) === JSON.stringify(item[key])) continue;
                if (item[key] === undefined) delete local[key];
                else local[key] = item[key];
                changed = true;
              }
            }
            for (const remote of item?.events || []) {
              if (!local || deleting.has(id)) continue;
              const event = local?.events.find(turn => turn.id === remote.id);
              if (!event) { local.events.push(remote); changed = true; continue; }
              if (remote.recentRead && !event.recentRead) { event.recentRead = true; changed = true; }
              if (remote.assisted !== undefined && event.assisted !== remote.assisted) { event.assisted = remote.assisted; changed = true; }
              if (remote.reply && (!event.reply || event.reveal && JSON.stringify(event.reply) !== JSON.stringify(remote.reply))) {
                event.reply = remote.reply;
                event.error = "";
                if (item.recognizedQuestion) local.recognizedQuestion = item.recognizedQuestion;
                running.delete(remote.id);
                changed = true;
              }
            }
            recordsEtag = null;
            continue;
          }
          if (JSON.stringify(item) === JSON.stringify(records.get(id))) continue;
          if (item) records.set(id, item);
          else records.delete(id);
          changed = true;
        }
      }
      syncError = "";
      if (outbox.size) recoverSubmissions();
      for (const [id, issue] of deliveryIssues) {
        const event = records.get(issue.recordId)?.events.find(turn => turn.id === id);
        if (!event || event.reply || (event.error && !oldDeliveryErrors.has(event.error))) {
          deliveryIssues.delete(id);
          changed = true;
        }
      }
    } catch (error) {
      if (leaving || !tabHasUser(userId)) return;
      if (restoreSaves.size && (error.temporary || error instanceof TypeError)) {
        scheduleSaveRecovery();
        return;
      }
      syncError = error instanceof TypeError ? (!recordsReady || waitingForRecord ?
        "学习记录暂时无法读取，请检查连接。" : "无法同步其他设备上的改动，请检查连接。") : error.message;
    }
    if (changed || previousError !== syncError || waitingForRecord) {
      updateBookCount();
      if (!suspended && view === "detail" && !syncError && location.hash === routeHash(view, current, review)) {
        const item = records.get(current);
        if (resolveSavedPractice(item)) return;
        if (!item || (review && !practiceFor(item, review))) { unavailable(); return; }
        if (waitingForRecord) {
          waitingForRecord = false;
          render();
          restorePosition();
          resumePending(item);
          return;
        }
      }
      render();
    }
  }

  function watchClassifications() {
    const items = Array.from(records.values());
    const waitingForDecision = items.some(item => item.intentPending);
    const waitingForTags = ["book","recap"].includes(view) && items.some(item => inBook(item) &&
      (!item.classification || (item.classification.stageBasis === "confirmed" && !item.classification.subject)));
    if (leaving || modelOffline() || document.hidden || (!waitingForDecision && !waitingForTags)) {
      window.clearTimeout(classificationTimer);
      classificationTimer = null;
      classificationDelay = 800;
      return;
    }
    if (classificationTimer) return;
    const timer = window.setTimeout(async () => {
      await refresh();
      if (classificationTimer !== timer) return;
      classificationTimer = null;
      classificationDelay = Math.min(classificationDelay * 2, 60000);
      watchClassifications();
    }, waitingForDecision ? classificationDelay : Math.max(classificationDelay, 5000));
    classificationTimer = timer;
  }

  async function writeSnapshots(id, state) {
    state.writing = true;
    state.error = "";
    state.rejected = false;
    while (state.pending && !deleting.has(id) && records.has(id)) {
      const snapshot = state.pending;
      state.inFlight = snapshot;
      state.pending = null;
      try {
        const {response,data}=await saveRecordTurns(userId,id,snapshot,(message,batch)=>{
          const item=records.get(id);
          for (const event of item?.events || []) {
            if (running.has(event.id) && batch.includes(event.id)) setMessage(item,event,message);
          }
        });
        if (!response.ok || data.ok !== true) {
          const waiting=snapshot.enqueue && response.status===429 && data.code==="queue_full" && data.saved===false;
          state.rejected = !waiting && (response.ok || response.status >= 400 && response.status < 500);
          if (state.rejected) recordSaves.reject(id, snapshot.saveId);
          throw new Error(data.error || "请确认登录状态和本地服务。");
        }
      } catch (error) {
        // A later edit may already have corrected the rejected snapshot.
        if (state.pending && !leaving && tabHasUser(userId)) {
          state.rejected = false;
          continue;
        }
        state.error = error instanceof TypeError ? "请检查网络连接。" : error.message;
        if (!state.pending) state.pending = snapshot;
        break;
      }
    }
    state.inFlight = null;
    state.writing = false;
    if (!tabHasUser(userId) || !records.has(id)) return false;
    if (leaving) {
      if (!state.pending) state.pending = {body:JSON.stringify(records.get(id)), enqueue:queuedTurnIds(records.get(id),outbox), saveId:recordSaves.saveId(id), retried:true};
      return false;
    }
    if (!state.error && !state.pending) {
      saves.delete(id);
      recordSaves.forget(id);
      saveRecoveryDelay = 1000;
    } else if (!state.rejected) scheduleSaveRecovery();
    if (view === "book" || view === "recap" || view === "detail" && id === current) {
      const panel = view === "detail" ? detail : book;
      const note = panel.querySelector(".saved-note");
      if (note) note.innerHTML = saveNote(records.get(id));
      const warnings = panel.querySelector(".save-errors");
      if (warnings) warnings.innerHTML = warning();
    }
    return !state.error && !state.pending && !deleting.has(id);
  }

  function flush(id, state) {
    if (deleting.has(id) || !records.has(id)) return Promise.resolve(false);
    if (!state.writing) state.done = writeSnapshots(id, state);
    return state.done;
  }

  function save(item, turn) {
    if (item.summaryOnly || leaving || !tabHasUser(userId)) return Promise.resolve(false);
    const body = JSON.stringify(item);
    const state = saves.get(item.id);
    const currentSnapshot=state?.pending || state?.inFlight;
    if (state?.writing && currentSnapshot?.body===body && currentSnapshot.enqueue===queuedTurnIds(item,outbox)) return state.done;
    const durable = recordSaves.remember(item, turn);
    return queueSnapshot(item, durable, false, body);
  }

  function queueSnapshot(item, durable, retried = false, body = JSON.stringify(item)) {
    records.set(item.id, item);
    localChanges.set(item.id, ++sequence);
    const state = saves.get(item.id) || {};
    state.durable = durable;
    saves.set(item.id, state);
    state.pending = {body, enqueue:queuedTurnIds(item,outbox), saveId:recordSaves.saveId(item.id), retried};
    updateBookCount();
    if (retried && recordSaves.rejected(item.id)) {
      state.rejected = true;
      state.error = "服务器未接受上一次修改。";
      return Promise.resolve(false);
    }
    return flush(item.id, state);
  }

  window.addEventListener("beforeunload", event => {
    if ([...saves.values()].some(state => !state.durable) && tabHasUser(userId)) { event.preventDefault(); event.returnValue = ""; }
  });
  window.addEventListener("huihui-preview-before-refresh", event => {
    if (saves.size || running.size || deleting.size) event.preventDefault();
  });
  window.addEventListener("pagehide", () => {
    followEdit?.abort();
    rememberPosition();
    rememberView();
    leaving = true;
    window.clearTimeout(recoveryTimer);
    recoveryTimer = null;
    window.clearTimeout(saveRecoveryTimer);
    saveRecoveryTimer = null;
    watchClassifications();
  });
  window.addEventListener("pageshow", event => { leaving = false; if (event.persisted) reconnect(); });

  function routeHash(next, id, practice) {
    if (next === "recap") return "#book/review";
    if (next === "exam" || next === "homework") return "#" + next + (id ? "/" + id : "");
    if (next !== "detail") return "#" + next;
    return "#q/" + encodeURIComponent(id) + (practice ? "/practice/" + encodeURIComponent(practice) : "");
  }

  function rememberView() {
    if (!tabHasUser(userId)) return;
    try { sessionStorage.setItem(viewKey, JSON.stringify({ view, current, bookFilters, review: Boolean(review), practiceId: review, positions: [...positions] })); } catch {}
  }

  function rememberPosition() {
    if (!renderedRoute || suspended || pendingPage) return;
    positions.delete(renderedRoute);
    positions.set(renderedRoute, window.scrollY);
    if (positions.size > 30) positions.delete(positions.keys().next().value);
  }

  function restorePosition() {
    if (!suspended && renderedRoute) window.scrollTo(0, positions.get(renderedRoute) || 0);
  }

  let openedFromBook, pendingBookFocus;
  function navigate(next, id = null, practice = null, { replace = false, unavailableLink = false, lookup = false, savedPractice = null } = {}) {
    const hash = routeHash(next, id, practice);
    const changed = renderedRoute !== hash;
    const returning = current === id && view === "detail" && next === "detail" && !practice && review;
    if (changed) {
      voice.close();
      document.querySelector("dialog.original-view[open]")?.close();
      followEdit?.abort();
      if (!skipRememberPosition) rememberPosition();
      finishPageWait();
      pickingStep = null;
      composing = false;
      deferredDetail = false;
    }
    skipRememberPosition = false;
    const fromTrash = view === "trash" && next !== "trash";
    const storedOrigin = history.state?.fromNotebook;
    if (next === "detail" && storedOrigin?.user === userId && storedOrigin.id === id) openedFromBook = storedOrigin;
    const fromBookRow = view === "detail" && openedFromBook?.id === current ? openedFromBook : null;
    if (next !== "detail" || openedFromBook?.id !== id) openedFromBook = null;
    if (fromTrash) trash.replaceChildren();
    if (current !== id || next !== "detail" || review !== practice) { confirmRemoval = null; removalError = ""; }
    if (current !== id || next !== "detail") { previews.clear(); originalPictures = null; }
    current = id;
    view = next;
    review = practice;
    missingRoute = unavailableLink;
    waitingForRecord = lookup;
    savedPracticeChoice = savedPractice;
    renderedRoute = hash;
    const target = new URL(location.href);
    if (target.searchParams.get("view") === "changelog") target.searchParams.delete("view");
    target.hash = hash;
    if (target.href !== location.href) {
      const state = openedFromBook ? {fromNotebook:openedFromBook}
        : fromBookRow?.route === hash ? {notebookRow:fromBookRow} : null;
      history[replace ? "replaceState" : "pushState"](state, "", target);
    }
    if (changed) {
      pendingBookFocus = null;
      if ((next === "book" || next === "recap") && !fromTrash) {
        const anchor = history.state?.notebookRow || fromBookRow;
        if (anchor?.user === userId && anchor.route === hash) pendingBookFocus = anchor;
      }
    }
    rememberView();
    onNavigate(next === "recap" ? "book" : next);
    if (next === "recap") document.title = "会会 · 原题复习";
    if (next === "trash" && changed) void loadTrash();
    render();
    if (fromTrash && next === "book") book.querySelector('.rv-trash-link')?.focus({preventScroll:true});
    if (changed) restorePosition();
    if (returning) {
      const link = detail.querySelector(`[data-open-practice="${CSS.escape(returning)}"]`) || detail.querySelector("[data-new-practice]");
      const historyList = link?.closest(".practice-history");
      if (historyList) historyList.open = true;
      link?.focus({preventScroll:true});
      if (historyList || !positions.has(hash)) link?.scrollIntoView({block:"nearest"});
    } else if (changed && practice) detail.querySelector("h1")?.focus({preventScroll:true});
    if (next === "detail") resumePending(records.get(id));
  }

  function unavailable() {
    navigate("book", null, null, { replace:true, unavailableLink:true });
  }

  function resolveSavedPractice(item) {
    if (!item || !savedPracticeChoice) return false;
    const {practiceId} = savedPracticeChoice;
    savedPracticeChoice = null;
    const chosen = practiceId ? practiceFor(item, practiceId) : unfinishedPractice(item) || latestPractice(item);
    if ((chosen?.id || null) === review) return false;
    navigate("detail", current, chosen?.id || null, {replace:true});
    return true;
  }

  function readLocation(saved, lookup = false) {
    const hash = location.hash;
    const batchRoute = /^#(exam|homework)(?:\/([a-f0-9-]{36}))?$/.exec(hash);
    if (batchRoute || (!hash && ["exam","homework"].includes(saved?.view))) {
      navigate(batchRoute?.[1] || saved.view, batchRoute?.[2] || (!hash && saved?.current) || null, null, {replace:true});
      return;
    }
    if (hash === "#trash" || (!hash && saved?.view === "trash")) {
      navigate("trash", null, null, { replace:true });
      return;
    }
    if (hash === "#book/review" || (!hash && saved?.view === "recap")) {
      navigate("recap", null, null, { replace:true });
      return;
    }
    if (!hash && saved?.view === "detail") {
      const item = records.get(saved.current);
      if (!item) {
        if ((!recordsReady || lookup) && typeof saved.current === "string" && saved.current) {
          navigate("detail", saved.current, saved.review && saved.practiceId || null, {replace:true, lookup:true, savedPractice:saved.review ? saved : null});
        } else unavailable();
        return;
      }
      const practice = saved.review && (saved.practiceId ? practiceFor(item, saved.practiceId) : unfinishedPractice(item) || latestPractice(item));
      navigate("detail", item.id, practice?.id || null, { replace:true });
      return;
    }
    if (!hash || ["#home", "#login", "#welcome", "#book"].includes(hash)) {
      navigate(hash === "#book" || (!hash && saved?.view === "book") ? "book" : "home", null, null, { replace:true });
      return;
    }
    const path = /^#q\/([^/]+)(?:\/practice\/([^/]+))?$/.exec(hash);
    if (path) {
      let id, practice;
      try {
        id = decodeURIComponent(path[1]);
        practice = path[2] ? decodeURIComponent(path[2]) : null;
      } catch { unavailable(); return; }
      const item = records.get(id);
      if (item && (!practice || practiceFor(item, practice))) {
        navigate("detail", id, practice, { replace:true });
        return;
      }
      if (!recordsReady || lookup) {
        navigate("detail", id, practice, {replace:true, lookup:true});
        return;
      }
    }
    unavailable();
  }

  function resumePending(item) {
    if (!item || modelOffline()) return;
    for (const event of item.events) {
      if (event.reply || deliveryIssues.has(event.id) || (event.error && !oldDeliveryErrors.has(event.error))) continue;
      if (!isQuestion(item) && (event.mode === "practice" || event.mode === "grade")) continue;
      if (!laneRunning(item, laneOf(event))) void execute(item.id, event.id);
    }
  }

  function laneRunning(item, lane) {
    return item.events.some(event => running.has(event.id) && laneOf(event) === lane);
  }

  function remotePending(item, event) {
    const job = observedJobs.get(item.id + "/" + event.id + "/" + event.recentRequestedAt);
    return pendingDelivery(event, deliveryIssues.get(event.id), job);
  }

  function laneOccupied(item, lane) {
    return laneRunning(item, lane) || item.events.some(turn => laneOf(turn) === lane && remotePending(item, turn));
  }

  function list() {
    return Array.from(records.values()).sort((a, b) => b.created - a.created);
  }

  function updateBookCount() {
    if (!recordsReady) return;
    let count = 0;
    for (const item of records.values()) if (inBook(item)) count++;
    onCount(count);
  }

  const recentList = document.getElementById("recent-list");
  const seenPrefix = "huihui.recent.read." + userId + ".";
  const recentChange = "huihui.recent.changed." + userId;
  const seenTurns = new Map();
  const sendingReads = new Set();
  const observedJobs = new Map();
  let recentMarkup;
  let recentLoad;
  let recentLimit = RECENT_PAGE;
  let recentTimer;
  let recentSyncTimer;
  let recentSyncDelay;
  let checkingRecent = false;
  let visiblePending = [];

  function notifyRecent() {
    if (!tabHasUser(userId)) return;
    try { localStorage.setItem(recentChange, newId()); } catch {}
  }

  function readTurn(id) {
    try { return localStorage.getItem(seenPrefix + id) || seenTurns.get(id); }
    catch { return seenTurns.get(id); }
  }

  async function syncRead(id, event) {
    if (event.recentRead || sendingReads.has(event.id) || !navigator.onLine) return;
    sendingReads.add(event.id);
    try {
      const response = await fetchPrivate("/api/records/" + encodeURIComponent(id) + "/read/" + encodeURIComponent(event.id), {
        method:"POST", headers:{"X-Notebook-User":userId,"Content-Type":"application/json"}, body:"{}",
        keepalive:true, signal:AbortSignal.timeout(8000)
      });
      if (!response.ok || leaving || !tabHasUser(userId)) return;
      const saved = records.get(id)?.events.find(turn => turn.id === event.id);
      if (saved) saved.recentRead = true;
      try {
        if (localStorage.getItem(seenPrefix + id) === event.id) localStorage.removeItem(seenPrefix + id);
      } catch {}
      notifyRecent();
    } catch { /* The local acknowledgement is retried on reconnect or on the next refresh. */ }
    finally { sendingReads.delete(event.id); }
  }

  function acknowledge(id, event) {
    if (!event?.reply || event.error || event.recentRead || !event.recentRequestedAt || !tabHasUser(userId)) return;
    seenTurns.set(id, event.id);
    try { localStorage.setItem(seenPrefix + id, event.id); } catch {}
    void syncRead(id, event);
  }

  function latestRequest(item) {
    let latest;
    for (const event of item.events) {
      if (Number.isFinite(event.recentRequestedAt) &&
          (!latest || event.recentRequestedAt >= latest.recentRequestedAt)) latest = event;
    }
    return latest;
  }

  function scheduleRecentCheck() {
    window.clearTimeout(recentTimer);
    if (checkingRecent || leaving || document.hidden || !navigator.onLine || !visiblePending.length) return;
    const next = Math.min(...visiblePending.map(({key}) => observedJobs.get(key)?.next ?? 0));
    if (!Number.isFinite(next)) return;
    recentTimer = window.setTimeout(checkRecent, Math.max(0, next - Date.now()));
  }

  async function checkRecent() {
    if (leaving || document.hidden || !navigator.onLine || !tabHasUser(userId)) return;
    checkingRecent = true;
    let settled = false;
    const changedPractice = new Set();
    let visibleTurnChanged = false;
    const due = visiblePending.filter(({key}) => (observedJobs.get(key)?.next ?? 0) <= Date.now());
    try {
      await Promise.all(due.map(async ({recordId, event, key}) => {
        let state = "unknown", message = "";
        let next = Date.now() + 4500;
        const since = observedJobs.get(key)?.since ?? Date.now();
        try {
          // A saved unanswered turn can outlive its server process. Only observe it here.
          const result = await fetchPrivate("/api/tutor/" + encodeURIComponent(recordId) + "/" + encodeURIComponent(event.id), {
            headers: {"X-Notebook-User":userId,"X-Notebook-Progress":"1"}, cache:"no-store", signal:AbortSignal.timeout(8000)
          });
          if (result.ok) {
            const receipt=await result.json();
            state=receipt.state;
            if (state==="pending") message=pendingMessage(receipt,event);
          } else if (result.status>=500) message=reconnecting;
          if (["done","failed"].includes(state)) settled = true;
          // A second tab can see the saved question before the tutor POST reaches the origin.
          if ((state === "interrupted" && (Date.now() - since > 30000 || Date.now() - event.recentRequestedAt > 30000)) ||
              [401,403,404].includes(result.status)) next = Infinity;
        } catch { message=reconnecting; }
        const previous=observedJobs.get(key);
        if (message===reconnecting && previous?.state==="pending") state="pending";
        const item = records.get(recordId);
        const before = event.mode === "practice" && item && practiceEntry(item).state;
        const visible = view === "detail" && recordId === current && item && practiceOf(event) === review;
        const wasPending = visible && remotePending(item, event);
        observedJobs.set(key, {state, next, since, message});
        if (before && before !== practiceEntry(item).state) changedPractice.add(recordId);
        if (visible && (wasPending !== remotePending(item, event) || previous?.message !== message)) visibleTurnChanged = true;
      }));
      if (settled && !leaving && tabHasUser(userId)) await refresh();
    } finally {
      checkingRecent = false;
      if (!leaving && tabHasUser(userId)) {
        if (changedPractice.size && view === "book") renderBook();
        if (visibleTurnChanged && view === "detail" && records.has(current)) renderDetail(records.get(current));
        else if (view === "detail" && changedPractice.has(current) && records.has(current)) {
          const item = records.get(current);
          if (latestPractice(item)) renderActivity(item, latestPractice(item));
        }
        renderRecent();
      }
    }
  }

  function renderRecent() {
    const recentSection = document.getElementById("recent");
    recentSection.hidden = recordsReady && records.size === 0;
    if (!recordsReady && !records.size) {
      if (syncError) {
        recentLoad?.();
        recentLoad = null;
        if (!recentList.querySelector("[data-retry-recent]")) recentList.innerHTML =
          '<span class="study-caption" role="status">最近对话暂时无法读取。</span><button type="button" class="recent-question" data-retry-recent>重新读取最近对话</button>';
      } else if (!recentLoad) {
        recentList.innerHTML = '<span aria-hidden="true"></span><span role="status" class="study-caption"></span>';
        const lines = recentList.firstElementChild;
        recentLoad = beginLoading(recentList, {status:recentList.lastElementChild, message:"正在读取最近对话…",
          placeholder:() => { lines.innerHTML = '<span class="loading-line"></span>'; }});
      }
      return;
    }
    if (recentLoad) { recentLoad({reveal:true}); recentLoad = null; }
    visiblePending = [];
    const recent = Array.from(records.values()).map(item => {
      const lastTurn = new Date(item.events.at(-1)?.created).getTime();
      const event = latestRequest(item);
      return {item, event, active: Math.max(item.created, lastTurn || 0, event?.recentRequestedAt || 0)};
    }).filter(({item,event}) => event || !item.sourceConversationId || !records.has(item.sourceConversationId))
      .sort((a, b) => b.active - a.active);
    let hasUnread = false;
    const markup = recent.slice(0,recentLimit).map(({item,event}) => {
      const plain = conversationTitle(readingExcerpt(titleFor(item), item.batchSource?.number));
      const topic = pictureIds(item).length && item.classification?.topics?.[0];
      const title = item.batchSource ? plain : starterFor(item)?.title || topic || plain;
      const selected = !suspended && view === "detail" && current === item.id ? ' aria-current="page"' : '';
      const branches = new Map();
      for (const turn of item.events) {
        if (!Number.isFinite(turn.recentRequestedAt)) continue;
        const branch = practiceOf(turn) ? "practice" : "original";
        if (!branches.has(branch) || turn.recentRequestedAt >= branches.get(branch).recentRequestedAt) branches.set(branch, turn);
      }
      let unread, pendingTurn;
      for (const activity of [...branches.values()].sort((a,b) => b.recentRequestedAt - a.recentRequestedAt)) {
        if (activity.error) continue;
        if (!activity.reply) {
          if (running.has(activity.id) || recovering(activity.id)) pendingTurn ??= activity;
          else if (!modelOffline() && !deliveryIssues.has(activity.id)) {
            const key = item.id + "/" + activity.id + "/" + activity.recentRequestedAt;
            visiblePending.push({recordId:item.id,event:activity,key});
            if (observedJobs.get(key)?.state === "pending") pendingTurn ??= activity;
          }
        } else if (!activity.recentRead) {
          if (readTurn(item.id) === activity.id) void syncRead(item.id,activity);
          else unread ??= activity;
        }
      }
      if (unread) hasUnread = true;
      const target = unread || pendingTurn;
      const activityLabel = pendingTurn && escape(activeMessage(pendingTurn,item.id) || "正在确认进度");
      const indicator = (pendingTurn ? `<span class="recent-pending" role="img" aria-label="${activityLabel}" title="${activityLabel}"></span>` : "") +
        (unread ? `<span class="recent-unread" role="img" aria-label="${practiceOf(unread) ? "练习有新进展" : "新回复"}" title="${practiceOf(unread) ? "练习有新进展" : "新回复"}"></span>` : "");
      return `<button type="button" class="recent-question" data-recent="${escape(item.id)}" data-activity="${escape(target?.id || "")}" title="${escape(plain)}"${selected}>
        <span class="recent-title">${escape(title)}</span>${indicator}</button>`;
    }).join("") + (recent.length > recentLimit ? '<button type="button" class="recent-question" data-more-recent>更多对话</button>' : "");
    if (recentMarkup !== markup) {
      const focused = recentList.contains(document.activeElement) && document.activeElement.closest("[data-recent]")?.dataset.recent;
      recentMarkup = markup;
      recentList.innerHTML = markup;
      if (focused) recentList.querySelector(`[data-recent="${CSS.escape(focused)}"]`)?.focus({preventScroll:true});
    }
    const visibleKeys = new Set(visiblePending.map(job => job.key));
    for (const key of observedJobs.keys()) if (!visibleKeys.has(key)) observedJobs.delete(key);
    scheduleRecentCheck();
    const delay = hasUnread ? 5000 : 30000;
    if (recentSyncDelay !== delay) {
      window.clearTimeout(recentSyncTimer);
      recentSyncTimer = null;
      recentSyncDelay = delay;
    }
    if (!recentSyncTimer && !leaving && !document.hidden && navigator.onLine) {
      // ETag refreshes propagate activity and read receipts from the student's other devices.
      recentSyncTimer = window.setTimeout(async () => {
        if (!leaving && !document.hidden && tabHasUser(userId)) await refresh();
        recentSyncTimer = null;
        if (!leaving && !document.hidden && tabHasUser(userId)) renderRecent();
      }, delay);
    }
  }
  window.addEventListener("storage", event => {
    if (leaving || !tabHasUser(userId)) return;
    if (event.key === recentChange) void refresh();
    if (event.key?.startsWith(seenPrefix)) {
      const id = event.key.slice(seenPrefix.length);
      if (event.newValue) seenTurns.set(id,event.newValue);
      else void refresh();
      renderRecent();
    }
  });
  recentList.addEventListener("click", event => {
    if (event.target.closest("[data-retry-recent]")) { void refresh(); return; }
    if (event.target.closest("[data-more-recent]")) {
      const oldCount = recentLimit;
      recentLimit += RECENT_PAGE;
      renderRecent();
      recentList.querySelectorAll("[data-recent]")[oldCount]?.focus();
      return;
    }
    const button = event.target.closest("[data-recent]");
    const id = button?.dataset.recent;
    if (id && records.has(id)) {
      const activity = records.get(id).events.find(turn => turn.id === button.dataset.activity);
      acknowledge(id, activity);
      navigate("detail", id, activity ? practiceOf(activity) : null);
    }
  });

  async function setKnown(id, known) {
    let item = records.get(id);
    if (item?.summaryOnly) {
      try { item = await loadRecord(item); }
      catch { syncError = "暂时无法读取完整记录，掌握状态还未修改。"; render(); return; }
    }
    if (!inBook(item) || deleting.has(id)) return;
    item.known = known;
    item.knownUpdated = Math.max(Date.now(), (item.knownUpdated || 0) + 1);
    save(item);
    render();
  }

  async function removeRecord(id) {
    if (!records.has(id) || deleting.has(id)) return;
    const pendingSave = saves.get(id);
    if (pendingSave && !await flush(id, pendingSave)) throw new Error("请先保存这次修改，再移入回收站。");
    if (!records.has(id) || deleting.has(id)) return;
    deleting.add(id);
    localChanges.set(id, ++sequence);
    try {
      const response = await fetchPrivate("/api/records/" + encodeURIComponent(id), {
        method: "DELETE", headers: { "X-Notebook-User": userId }
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || "移入回收站未完成，请重试。");
      }
      records.delete(id);
      trashEntries = null;
      trashLoad = null;
      trashError = "";
      localChanges.set(id, ++sequence);
      saves.delete(id);
      recordSaves.forget(id);
      updateBookCount();
      if (current === id) current = null;
      if (view === "trash") void loadTrash();
    } catch (error) {
      throw error instanceof TypeError ? new Error("无法连接本机服务，请稍后重试。") : error;
    } finally {
      deleting.delete(id);
      const state = saves.get(id);
      if (state && !state.writing && state.pending) void flush(id, state);
    }
    render();
  }

  async function trashRequest(path = '', method = 'GET') {
    const response = await fetchPrivate('/api/trash' + path, {method, cache:'no-store', headers:{'X-Notebook-User':userId}})
      .catch(() => { throw new Error('暂时无法连接回收站，请重试。'); });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '回收站请求未完成，请重试。');
    return data;
  }

  let reviewTools;
  let loadingReview;
  let reviewLoadFailed = false;
  let trashEntries = null;
  let trashLoad;
  let trashError = "";

  async function loadTrash() {
    if (trashLoad) return;
    const request = {};
    trashLoad = request;
    trashError = "";
    try {
      const data = await trashRequest();
      if (!Array.isArray(data.records)) throw new Error("暂时无法读取回收站。");
      if (trashLoad === request && tabHasUser(userId)) trashEntries = data.records;
    } catch (error) {
      if (trashLoad === request) trashError = error.message;
    } finally {
      if (trashLoad === request) {
        trashLoad = null;
        if (view === "trash" && !leaving && !suspended && tabHasUser(userId)) renderBook();
      }
    }
  }
  const reviewOptions = {
    loadRecord,
    onReviewViewed: feedback ? id => feedback.enqueue(id, id, "review_viewed") : null,
    getRecords: () => list().filter(inBook),
    getPendingCount: () => modelOffline() ? 0 : Array.from(records.values()).filter(item => item.notebookKind === "pending" && item.intentPending).length,
    openRecord(id) {
      if (!records.has(id)) return;
      const rows = [...book.querySelectorAll("button[data-open]")];
      const index = rows.findIndex(row => row.dataset.open === id);
      openedFromBook = {user:userId, route:renderedRoute, id, index};
      history.replaceState({...history.state, notebookRow:openedFromBook}, "");
      navigate("detail", id);
    },
    openRecap() { navigate("recap"); },
    closeRecap() { navigate("book"); },
    attachPictures,mountSource,
    setKnown,
    reloadTrash: loadTrash,
    async restoreRecord(id) {
      const originPage = trash.firstElementChild;
      const data = await trashRequest('/' + encodeURIComponent(id) + '/restore', 'POST');
      if (!data.ok) throw new Error('还原未完成，请重试。');
      trashLoad = null;
      if (trashEntries) trashEntries = trashEntries.filter(item => item.id !== id);
      if (view === "trash" && trash.firstElementChild !== originPage) {
        trash.replaceChildren();
        renderBook();
      }
      // A previous sync may have started while this record was still in the recycle bin.
      if (refreshing) await refreshing;
      await refresh();
    },
    askNew: () => navigate("home"),
    getWarning: warning,
    onFilterChange(filters) {
      bookFilters = filters;
      rememberView();
    }
  };

  function finishPageWait(reveal = false) {
    if (!pendingPage) return;
    pendingPage.finish?.({reveal});
    pendingPage = null;
  }

  function prepareStyles() {
    if (stylesReady || styleRequest || styleLoadFailed) return;
    styleRequest = Promise.resolve().then(loadStyles).then(() => { stylesReady = true; })
      .catch(() => { styleLoadFailed = true; }).finally(() => {
        styleRequest = null;
        if (!leaving && tabHasUser(userId) && view !== "home") render();
      });
  }

  function waitForPage(panel, title, message, error = "") {
    if (pendingPage?.route === renderedRoute && pendingPage.error === error) return;
    finishPageWait();
    const inherited = !error && takePageWait?.(panel,title);
    if (inherited) {
      pendingPage = {route:renderedRoute,error,finish:inherited};
      return;
    }
    panel.innerHTML = `<section class="study-wrap ${view === 'detail' ? 'study-detail' : 'study-book'}">
      <div class="study-heading"><h1 tabindex="-1">${escape(title)}</h1></div>
      <div data-page-content aria-hidden="true"></div>
      ${error ? `<p class="study-caption" role="alert">${escape(error)}</p><button class="study-quiet" data-retry-page type="button">重新加载</button>` :
        '<p class="study-caption" role="status"></p>'}</section>`;
    const finish = error ? null : beginLoading(panel, {
      status:panel.querySelector('[role="status"]'), message,
      placeholder:() => { panel.querySelector("[data-page-content]").innerHTML = '<span class="loading-line"></span><span class="loading-line"></span>'; }
    });
    pendingPage = {route:renderedRoute, error, finish};
  }

  function renderBook() {
    if (suspended) { deferredView = true; return; }
    const recycling = view === "trash";
    const panel = recycling ? trash : book;
    const title = recycling ? '回收站' : view === 'recap' ? '原题复习' : '我的错题本';
    if (!reviewTools && !loadingReview && !reviewLoadFailed) {
      loadingReview = Promise.all([loadModule(new URL("./review.js", import.meta.url)), loadStylesheet(new URL("./review.css", import.meta.url))]).then(([{createReview}]) => {
        reviewTools = createReview(reviewOptions, bookFilters);
      }).catch(() => { reviewLoadFailed = true; }).finally(() => {
        loadingReview = null;
        if (!leaving && !suspended && tabHasUser(userId) && ["book","recap","trash"].includes(view)) renderBook();
      });
    }
    const dataReady = recycling ? trashEntries !== null : recordsReady;
    if (!stylesReady || !reviewTools || !dataReady) {
      const error = styleLoadFailed ? "页面样式暂时无法读取，请重试。" : reviewLoadFailed ?
        "页面暂时打不开，请重试。" : !dataReady && (recycling ? trashError : syncError);
      waitForPage(panel, title, recycling ? "正在读取回收站…" : view === "recap" ? "正在读取要复习的原题…" : "正在读取错题本…", error || "");
      return;
    }
    const wasWaiting = Boolean(pendingPage);
    finishPageWait(true);
    if (recycling) reviewTools.renderTrash(trash, trashEntries, trashError);
    else reviewTools.render(book, view === "recap" ? reviewTools.group() : null);
    if (wasWaiting) restorePosition();
    if (pendingBookFocus && !recycling) {
      const {id, index} = pendingBookFocus;
      pendingBookFocus = null;
      const rows = book.querySelectorAll("button[data-open]");
      const target = book.querySelector(`button[data-open="${CSS.escape(id)}"]`)
        || rows[Math.max(0, Math.min(index, rows.length - 1))]
        || book.querySelector('[data-filter][aria-pressed="true"],[data-back-to-book],[data-insights]');
      target?.focus({preventScroll:true});
    }
  }

  function saveNote(item) {
    const state = saves.get(item.id);
    if (!state) return savedStatus(item);
    return state.rejected ? "保存失败" : "正在保存…";
  }

  function warning() {
    const errors = Array.from(saves).filter(([, state]) => state.error && state.rejected);
    const checkingTurn = view === "detail" && records.get(current)?.events.some(event => activeMessage(event));
    const sync = syncError && !checkingTurn ? `<div class="save-warning" role="alert">${escape(syncError)} <button class="study-quiet" type="button" data-sync>重试同步</button></div>` : "";
    const route = missingRoute ? '<p class="save-warning" role="status">这条题目链接暂时无法打开。</p>' : "";
    const saving = (view === "book" || view === "recap") && [...saves.values()].some(state => !state.rejected)
      ? '<p class="study-caption" role="status">正在保存修改…</p>' : "";
    return route + sync + saving + errors.map(([id, state]) => `<div class="save-warning" role="alert">题目保存失败。${escape(state.error)}
      <button type="button" class="study-quiet" data-save-again="${escape(id)}">重试保存</button></div>`).join("");
  }
  function elapsed(id) {
    const seconds = Math.floor((Date.now() - running.get(id)) / 1000);
    return seconds ? ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "";
  }

  function updateWaitTimes() {
    for (const node of detail.querySelectorAll("[data-elapsed]")) {
      if (running.has(node.dataset.elapsed)) node.textContent = elapsed(node.dataset.elapsed);
    }
  }

  function pending(event) {
    if (modelOffline() && !running.has(event.id) && !deliveryIssues.has(event.id)) {
      return `<div class="study-retry" role="status">当前为离线模式，暂不生成回答。启用模型后，请在原题本里刷新重试。</div>`;
    }
    if (running.has(event.id)) return `<div class="pending-answer"><p role="status" class="study-loading"${partialAnswers.has(event.id) ? " hidden" : ""}>${activeMessage(event) || (event.reveal ? "正在打开参考解答…" : liveMessage[event.mode])}<span aria-hidden="true" data-elapsed="${escape(event.id)}">${elapsed(event.id)}</span></p>
      <div class="study-prose answer-preview" data-answer-preview="${escape(event.id)}" aria-busy="true"${partialAnswers.has(event.id) ? "" : " hidden"}>${displayText(partialAnswers.get(event.id) || "", true)}</div><small${partialAnswers.has(event.id) ? " hidden" : ""}>可以先看其他题，回答会存回这里。</small></div>`;
    if (records.has(current) && remotePending(records.get(current), event)) {
      return `<div class="pending-answer"><p role="status" class="study-loading">${activeMessage(event) || "正在确认进度…"}</p><small>可以先看其他题，回答会存回这里。</small></div>`;
    }
    return `<div class="study-retry" role="status"><span>${escape(event.error || (deliveryIssues.has(event.id) ? "暂时未能确认回答，可以重新连接。" : "上次回答中断了，可以接着重试。"))}</span>
      <button type="button" data-retry="${escape(event.id)}" class="study-quiet">重试</button></div>`;
  }

  function turnPictures(event, label) {
    return event.imageIds?.length ? `<details class="study-picture" data-turn-photos="${escape(event.id)}"><summary>查看${label}（${event.imageIds.length} 张）${studyIcon("chevron-down")}</summary><div class="picture-content"></div></details>` : "";
  }

  function gradeView(event, known) {
    const result = practiceFeedback(event);
    const masteryId = escape(event.id);
    let action = "";
    if (known !== undefined && result.retry) {
      action = `<button class="study-quiet" type="button" data-switch-mode="answer">${result.retry}</button>`;
    } else if (known !== undefined && result.mastery) {
      action = known
        ? `<span tabindex="-1" data-feedback-mastery="${masteryId}">${studyIcon("check-icon")}原题已熟悉</span>`
        : `<button class="study-quiet" type="button" data-known="true" data-feedback-mastery="${masteryId}">我已掌握原题</button>`;
    }
    const text = event.message ? `<div class="study-prose">${displayText(event.message)}</div>` : "";
    return `<section class="study-panel study-feedback" data-turn="${masteryId}">
      ${event.reveal ? "" : `<div class="user-turn"><span class="sr-only">你的作答</span>${text}${turnPictures(event, "作答图片")}</div>`}
      <h2 class="reply-speaker">${studyIcon("brand-icon")}${result.title}</h2>
      ${event.reply ? explanation(event) : pending(event)}${action ? `<div class="feedback-mastery">${action}</div>` : ""}</section>`;
  }

  function composer(key, label, placeholder, busy, form = "data-follow", actions = "") {
    const follow = form === "data-follow";
    const draft = follow ? photoDrafts.get(key) : answerDraft(key);
    const attachment = follow ? "追问" : "作答";
    const citation = follow && citations.get(key);
    const locked = busy || Boolean(draft?.working);
    const tray = draft?.photos.map((photo, index) => `<li><button type="button" data-edit-follow-photo="${escape(photo.id)}" aria-label="编辑第 ${index + 1} 张附图" ${locked ? "disabled" : ""}><img src="${escape(photo.url)}" alt=""></button>
      <button type="button" data-remove-follow-photo="${escape(photo.id)}" aria-label="移除第 ${index + 1} 张附图" ${locked ? "disabled" : ""}>×</button></li>`).join("");
    return `<div class="follow-dock">${citation && !review ? '' : actions}
      ${citation ? `<div class="quoted-step"><div class="study-prose">${displayText(citation.step)}</div>
        <button type="button" class="study-quiet" aria-label="取消引用" data-drop-quote="${escape(key)}" ${locked ? 'disabled' : ''}>×</button></div>` : ""}
      ${tray ? `<ol class="follow-photo-tray" aria-label="待发送的${attachment}附图">${tray}</ol>` : ""}
      ${draft?.notice ? `<p class="study-caption" role="status">${escape(draft.notice)}</p>` : ""}
      <form class="study-form follow-form" ${form}>
      <input type="file" data-follow-files accept="image/jpeg,image/png,image/webp,image/heic,image/heif" multiple hidden>
      <button type="button" class="study-quiet" data-camera-follow aria-label="拍照${attachment}" title="拍照" ${locked ? "disabled" : ""}>${studyIcon("camera-icon")}</button>
      <button type="button" class="study-quiet" data-pick-follow-photo aria-label="添加${attachment}图片" title="添加图片" ${locked ? "disabled" : ""}>
      <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="15" cy="9" r="1"/><path d="m4 17 5-5 4 4 3-3 4 4"/></svg></button>
      <button type="button" class="study-quiet" data-dictate aria-label="语音输入" title="语音输入" ${locked ? "disabled" : ""}>${studyIcon("mic-icon")}</button>
      <label for="study-follow">${label}</label><textarea data-draft="${escape(key)}" id="study-follow" maxlength="${MAX_TEXT}" rows="1" placeholder="${citation ? "直接发送讲解这一步，或补充你的疑问…" : placeholder}" ${draft?.working ? "readonly" : ""} ${draft?.photos.length || citation ? "" : "required"}>${escape(readDraft(key))}</textarea>
      ${follow ? followSendButton(locked) : `<button type="submit" class="study-primary grade-submit" ${locked ? "disabled" : ""} aria-label="提交批改"><span>提交</span>批改</button>`}</form></div>`;
  }

  function questionActions(busy) {
    return `<div class="composer-actions" role="group" aria-label="快捷追问">${questionShortcuts.map(({ key, label, message }) =>
      `<button type="button" class="study-quiet" data-follow-shortcut="${key}" title="${escape(message)}" aria-disabled="${busy}">${label}</button>`
    ).join("")}</div>`;
  }

  function practiceComposer(item, practice, busy) {
    if (!practice?.reply || !isQuestion(item)) return "";
    const id = practice.id, safeId = escape(id);
    const grades = item.events.filter(turn => turn.mode === "grade" && turn.practiceId === id);
    const last = grades.findLast(turn => !turn.reveal);
    const mode = readDraft("mode-" + id) || (last?.reply?.verdict === "correct" ? "follow" : "answer");
    const ask = mode === "follow";
    const key = ask ? "follow-" + id : id;
    const reveal = grades.some(turn => turn.reveal);
    const actions = `<div class="composer-actions practice-modes" role="group" aria-label="练习方式">
      <button type="button" class="study-quiet" aria-pressed="${!ask}" data-switch-mode="answer">写答案</button>
      <button type="button" class="study-quiet" aria-pressed="${ask}" data-switch-mode="follow">问个提示</button>
      ${reveal ? "" : `<button type="button" class="study-quiet" data-reveal="${safeId}" ${busy ? "disabled" : ""}>看解答</button>`}</div>`;
    return composer(key, ask ? "练习追问" : "你的作答", ask ? "关于这道题，接着问…" : "写答案或拍照…",
      busy, ask ? "data-follow" : `data-grade="${safeId}"`, actions);
  }

  function collectAction(item, turn) {
    if (!item.confirmableTurns?.includes(turn)) return "";
    return `<button type="button" class="study-quiet" data-confirm-turn="${escape(turn)}" ${correcting.has(item.id) ? "disabled" : ""}>这是题目，收进错题本</button>`;
  }

  function classificationDetails(item) {
    const labels = item.classification;
    if (!labels?.stage) return "";
    const previous = detail.querySelector(`[data-stage-of="${CSS.escape(item.id)}"][open]`);
    const staged = previous?.querySelector("select")?.value || "";
    const source = {source_text:"原题文字", source_image:`第 ${Number(labels.stageImage)} 张图`, curriculum:"题目要求"}[labels.stageBasis];
    const citation = source && labels.stageQuote ? `${source} · “${labels.stageQuote}”` : "";
    const name = labels.stage === "不确定" ? "学段待定" : labels.stage + (labels.grade ? " · " + labels.grade : "");
    return `<details class="study-classification" data-stage-of="${escape(item.id)}" ${previous ? "open" : ""}>
      <summary>${escape(name)}</summary>
      ${citation ? `<p>${escape(citation)}</p>` : labels.stageBasis === "confirmed" ? '<p>已由本人确认</p>' : ""}
      <label>学段 <select data-stage-select><option value="">选择学段</option>${["小学","初中","高中","其他"].map(stage =>
        `<option ${staged === stage ? "selected" : ""}>${stage}</option>`).join("")}</select></label>
      <button type="button" class="study-quiet" data-confirm-stage ${correcting.has(item.id) ? "disabled" : ""}>确认</button></details>`;
  }

  async function correct(item, change) {
    if (correcting.has(item.id) || leaving || !tabHasUser(userId)) return;
    correcting.add(item.id);
    correctionMessages.set(item.id, "正在保存…");
    renderDetail(item);
    try {
      const response = await fetchPrivate("/api/records/" + encodeURIComponent(item.id) + "/confirm", {
        method: "POST", headers: {"X-Notebook-User":userId, "Content-Type":"application/json"}, body:JSON.stringify(change)
      });
      if (!response.ok) throw new Error((await response.json()).error || "未能确认，请重试。");
      correctionMessages.set(item.id, change.stage ? "学段已确认" : "已收进错题本");
    } catch (error) {
      correctionMessages.set(item.id, error.message || "未能确认，请重试。");
    } finally {
      correcting.delete(item.id);
      if (!leaving && tabHasUser(userId)) {
        if (refreshing) await refreshing;
        recordsEtag = null;
        await refresh();
        if (!leaving && tabHasUser(userId) && current === item.id && view === "detail" && records.has(item.id)) {
          const editing = detail.contains(document.activeElement) && document.activeElement.matches("textarea,input,select");
          renderDetail(records.get(item.id));
          if (!editing) detail.querySelector(change.stage ? "[data-stage-of] summary" : "[data-correction-status]")?.focus({preventScroll:true});
        }
      }
    }
  }

  function eventView(item, event, collected, latestGrade) {
    const anchor = `data-turn="${escape(event.id)}"`;
    if (event.mode === "grade") return gradeView(event, inBook(item) && latestGrade === event ? item.known : undefined);
    const speaker = `<h2 class="reply-speaker">${studyIcon("brand-icon")}会会<span class="sr-only">的解答</span></h2>`;
    if (event.mode === "followup") return `<section class="study-panel thread-turn" ${anchor}>
      <div class="user-turn"><span class="sr-only">你的追问</span><div class="study-prose followup-question">${displayText(event.label || event.message)}</div>${turnPictures(event, "追问附图")}</div>
      ${speaker}${event.reply ? explanation(event) : pending(event)}${collected ? `<button type="button" class="study-quiet" data-conversation="${escape(collected.id)}">查看收录的原题 ${studyIcon("arrow-right")}</button>` : collectAction(item, event.id)}</section>`;
    const source = item.batchSource;
    if (source?.currentStatus && event.reply) {
      const verdict = {correct:"原作答正确",wrong:"原作答有误",suggestion:"可以改进",uncertain:"待确认"}[source.currentStatus] || "已更新";
      return `<section class="study-panel answer-panel" ${anchor}>${speaker}
        <h3>最新判定 · ${verdict}</h3>
        ${source.currentAnswer ? `<div class="study-prose">原作答　${displayText(source.currentAnswer)}</div>` : ""}
        <div class="study-prose">${displayText(source.currentFeedback || "请回到原报告查看详情。")}</div>
        <details class="study-picture"><summary>查看最初的批改记录</summary>${explanation(event,true)}</details></section>`;
    }
    return `<section class="study-panel answer-panel" ${anchor}>${speaker}
      ${event.reply ? explanation(event, Boolean(item.batchSource)) : pending(event)}</section>`;
  }

  function unfinishedPractice(item) {
    return item.events.findLast(event => event.mode === "practice" && !event.reply)
      || item.events.findLast(event => event.mode === "practice" &&
        !item.events.some(turn => turn.mode === "grade" && turn.practiceId === event.id && turn.reply));
  }

  function latestPractice(item) {
    return item.events.findLast(event => event.mode === "practice");
  }

  function practiceFor(item, id) {
    return item.events.find(event => event.mode === "practice" && event.id === id);
  }

  function practiceEntry(item) {
    const practices = item.events.filter(turn => turn.mode === "practice");
    const pending = practices.find(turn => !turn.reply);
    if (!pending) return {practices, state:"idle", label:practices.length ? "再次生成同类题" : "生成同类题"};
    if (running.has(pending.id) || remotePending(item, pending)) return {practices, pending, state:"pending", label:activeMessage(pending,item.id) || "正在确认进度…"};
    return {practices, pending, state:"retry", label:"重试生成"};
  }

  function practiceLinks(item, canGenerate) {
    const {practices, pending, state, label} = practiceEntry(item);
    const create = canGenerate ? `<button type="button" class="study-practice-action" data-new-practice data-state="${state}" ${state === "retry" ? `data-practice-error="${escape(pending.id)}"` : ""}
      ${state === "pending" ? 'aria-disabled="true"' : ""}>${state === "pending" ? '<span class="recent-pending" aria-hidden="true"></span>' : studyIcon("compose-icon")}${label}</button>` : "";
    const status = new Map();
    for (const turn of item.events) {
      if (turn.mode !== "grade" || !turn.reply || (turn.reveal && status.has(turn.practiceId))) continue;
      const outcome = verdictLabels.get(turn.reply.verdict);
      status.set(turn.practiceId, turn.reveal ? "已看解答" : outcome || "已批改");
    }
    const links = practices.flatMap((turn, index) => turn.reply ? [
      `<a href="${routeHash("detail", item.id, turn.id)}" data-open-practice="${escape(turn.id)}">${practiceLabel(index + 1)}<small>${status.get(turn.id) || "未作答"}</small></a>`
    ] : []);
    const history = links.length > 2 ? `<details class="practice-history"><summary>更早的 ${links.length - 2} 题</summary><div>${links.slice(0,-2).reverse().join("")}</div></details>` : "";
    const issue = canGenerate && state === "retry"
      ? '<span class="practice-failure study-caption" role="status">' + escape(practiceFailure(pending.error)) + '</span>' : "";
    return create + issue + (links.length ? `<div class="practice-index">${links.slice(-2).reverse().join("")}${history}</div>` : "");
  }

  async function startPractice(id) {
    const item = records.get(id);
    if (!canPreparePractice(item) || deleting.has(id) ||
        view !== "detail" || current !== id || review) return;
    const {state, pending} = practiceEntry(item);
    if (state === "pending") return;
    if (pending) {
      feedback?.enqueue(id, pending.id, "manual_retry");
      void execute(id,pending.id,{requested:true});
      return;
    }
    const previous = latestPractice(item);
    const eventId = await nextPracticeId(id, previous?.id);
    const live = records.get(id);
    if (leaving || !tabHasUser(userId) || !isQuestion(live) || deleting.has(id) || latestPractice(live)?.id !== previous?.id) return;
    append(live, "practice", { id:eventId });
  }

  async function readOriginalPicture(id) {
    const url = await readPicture(id);
    if (!url?.startsWith("data:image/jpeg;base64,")) throw new Error("这张原图已找不到，已保存的解答仍可查看。");
    const image = new Image();
    image.src = url;
    try { await image.decode(); }
    catch { throw new Error("这张原图无法显示，请重新读取。"); }
    return url;
  }

  function attachPictures(frame, ids, reopen, name = "题目原图") {
    if (!frame) return;
    frame.addEventListener("toggle", () => {
      if (!frame.open) return;
      const holder = frame.querySelector(".picture-content");
      if (holder.children.length) return;
      ids.forEach((id, index) => {
        const slot = document.createElement("div");
        const label = document.createElement("p");
        label.className = "study-caption";
        label.textContent = `第 ${index + 1} 张，共 ${ids.length} 张`;
        if (ids.length === 1) label.hidden = true;
        const content = document.createElement("div");
        slot.append(label, content);
        holder.append(slot);
        function showImage(url) {
          const image = document.createElement("img");
          image.alt = `第 ${index + 1} 张${name}`;
          image.src = url;
          content.replaceChildren(image);
        }
        async function loadPicture() {
          if (typeof previews.get(id) === "string") { showImage(previews.get(id)); return; }
          const status = document.createElement("span");
          status.setAttribute("role","status");
          content.replaceChildren(status);
          const finish = beginLoading(content, {status, message:"正在读取原图…",
            placeholder:() => {
              const line = document.createElement("span");
              line.className = "loading-line";
              line.setAttribute("aria-hidden", "true");
              content.prepend(line);
            }});
          if (!previews.has(id)) previews.set(id, readOriginalPicture(id));
          const request = previews.get(id);
          try {
            const url = await request;
            if (previews.get(id) === request && tabHasUser(userId)) previews.set(id,url);
            finish({reveal:true});
            if (frame.contains(content) && tabHasUser(userId)) showImage(url);
          } catch (error) {
            finish();
            if (previews.get(id) === request) previews.delete(id);
            if (!frame.contains(content) || !tabHasUser(userId)) return;
            status.textContent = error.message || "原图读取失败。";
            const retry = document.createElement("button");
            retry.className = "study-quiet";
            retry.type = "button";
            retry.textContent = "重试";
            retry.setAttribute("aria-label",`重新读取第 ${index + 1} 张原图`);
            retry.addEventListener("click",loadPicture,{once:true});
            content.replaceChildren(status,retry);
          }
        }
        void loadPicture();
      });
    });
    frame.open = reopen;
  }

  const sourceLayout = matchMedia("(min-width:1190px)");
  sourceLayout.addEventListener("change", () => {
    if (!sourceLayout.matches || view !== "detail") return;
    const panel = detail.querySelector("[data-question-source]");
    if (panel && !panel.childElementCount && records.has(current)) mountSource(panel, records.get(current));
    const frame = detail.querySelector("[data-picture]");
    if (frame) frame.open = true;
  });

  function showOriginal(item) {
    const viewer = document.createElement("dialog");
    viewer.className = "original-view";
    viewer.setAttribute("aria-label", "题目原图");
    viewer.innerHTML = `<header><strong>题目原图</strong><form method="dialog"><button class="study-quiet">关闭</button></form></header>
      ${item.batchSource ? '<section class="source-panel"></section>' :
        '<details class="study-picture"><summary>原图</summary><div class="picture-content"></div></details>'}`;
    document.body.append(viewer);
    viewer.addEventListener("close", () => viewer.remove(), {once:true});
    viewer.showModal();
    if (item.batchSource) mountSource(viewer.querySelector(".source-panel"),item);
    else attachPictures(viewer.querySelector("details"),pictureIds(item),true);
  }

  function offerRestore(id) {
    document.querySelector(".restore-notice")?.remove();
    const toast = document.createElement("div");
    toast.className = "restore-notice";
    toast.setAttribute("role","status");
    toast.innerHTML = '<span>已移入回收站</span><button class="study-quiet" type="button">撤销</button>';
    document.body.append(toast);
    const button = toast.querySelector("button");
    const timeout = setTimeout(() => toast.remove(), 8000);
    button.onclick = async () => {
      clearTimeout(timeout);
      button.disabled = true;
      try {
        await reviewOptions.restoreRecord(id);
        toast.remove();
      } catch {
        toast.querySelector("span").textContent = "还原未完成，可在回收站重试";
        button.remove();
        setTimeout(() => toast.remove(), 5000);
      }
    };
  }

  document.addEventListener("click", event => {
    const menu = detail.querySelector(".thread-more[open]");
    if (menu && !menu.contains(event.target)) menu.open = false;
  });
  detail.addEventListener("keydown", event => {
    const menu = detail.querySelector(".thread-more[open]");
    if (menu && event.key === "Escape") {
      menu.open = false;
      menu.querySelector("summary").focus();
    }
  });

  function renderDetail(item) {
    if (item?.summaryOnly) {
      const title = review ? "同类练习" : "题目讲解";
      waitForPage(detail,title,"正在打开这段对话…");
      void loadRecord(item).then(() => {
        if (current === item.id && view === "detail" && !leaving && pendingPage) {
          updateBookCount();
          render();
          resumePending(records.get(item.id));
        }
      }).catch(() => {
        if (current === item.id && view === "detail" && !leaving) waitForPage(detail,title,"","这道题暂时无法读取，请重新加载。");
      });
      return;
    }
    if (suspended) { deferredView = true; return; }
    if (!stylesReady) {
      waitForPage(detail, review ? "同类练习" : "题目讲解", "正在打开这段对话…", styleLoadFailed ? "页面样式暂时无法读取，请重试。" : "");
      return;
    }
    if (composing) { deferredDetail = true; return; }
    const question = isQuestion(item);
    const sourceId = item.sourceConversationId;
    document.title = "会会 · " + (review ? "同类练习" : question ? "题目讲解" : "学习对话");
    const collected = new Map();
    if (!question) {
      for (const child of records.values()) {
        if (child.sourceConversationId === item.id) collected.set(child.sourceEventId, child);
      }
    }
    const busy = laneOccupied(item, review || "original");
    const solved = hasSolution(item);
    const subject = question && (item.classification?.subject || starterFor(item)?.subject);
    const reviewPractice = review ? practiceFor(item, review) : null;
    const focus = document.activeElement;
    const editing = detail.contains(focus) && focus.matches("textarea[data-draft]");
    const selection = editing ? [focus.selectionStart, focus.selectionEnd] : null;
    const focusAttribute = detail.contains(focus) && ["data-new-practice", "data-open-practice", "data-follow-shortcut"]
      .find(attribute => focus.hasAttribute(attribute));
    const openPhotos = new Set(Array.from(detail.querySelectorAll("[data-turn-photos][open]"), el => el.dataset.turnPhotos));
    const ids = pictureIds(item);
    const shown = item.events.filter(event => event.mode !== "practice" && practiceOf(event) === review);
    const latestGrade = shown.findLast(event => event.mode === "grade" && !event.reveal);
    const practices = item.events.filter(event => event.mode === "practice");
    const name = reviewPractice ? practiceLabel(practices.indexOf(reviewPractice) + 1) : "";
    const batchSource = !review && item.batchSource;
    const savedViewer=detail.querySelector("[data-question-source]");
    const origin = batchSource && ["exam","homework"].includes(batchSource.kind) && batchSource.id
      ? `<a href="#${batchSource.kind}/${encodeURIComponent(batchSource.id)}">返回${batchSource.kind === "exam" ? "考卷" : "作业"}</a>` : "";
    const canPrepare = canPreparePractice(item);
    const withImage = !review && (batchSource || ids.length > 0);
    const menuOpen = detail.querySelector(".thread-more[open]")?.dataset.record === item.id;
    const fromReview = openedFromBook?.route === "#book/review";
    detail.innerHTML = `<article class="study-wrap study-detail${withImage ? " study-split" : ""}">
      <div class="thread-column">
      <div class="study-detail-top">${review ? `<button type="button" class="study-quiet original-button" data-original>${studyIcon("arrow-right")}返回原题</button>` :
        `<div class="study-crumb"><button type="button" class="study-quiet" ${question ? (fromReview ? "data-return-recap" : "data-book") : "data-home"}>${question ? studyIcon("book-icon") + (fromReview ? "复习" : "错题本") : studyIcon("compose-icon") + "提问"}</button>
        ${studyIcon("chevron-down")}<span>${subject && subject !== "不确定" ? escape(subject) : question ? "解题" : "对话"}</span></div>
        <div class="study-chat-status">
          ${question && solved ? `<button type="button" class="study-quiet" data-call aria-label="和会会通话" title="和会会通话" ${busy ? "disabled" : ""}>${studyIcon("phone-icon")}<span>通话</span></button>` : ""}
          ${withImage ? '<button type="button" class="study-quiet" data-view-source>看原图</button>' : ""}
          <details class="thread-more" data-record="${escape(item.id)}" ${menuOpen ? "open" : ""}>
            <summary class="study-quiet" aria-label="更多操作" title="更多操作"></summary>
            <div class="thread-options">
              <span class="saved-note">${saveNote(item)}</span>
              <time>${formatDate(item.created)}</time>
              ${question ? classificationDetails(item) : ""}
              <button type="button" class="study-quiet" data-delete-record>${studyIcon("trash-icon")}移入回收站</button>
            </div>
          </details>
        </div>`}</div>
      ${!review && confirmRemoval === item.id ? `<div class="study-chat-confirm"><p>将${question ? "这道题" : "这段对话"}移入回收站？还原后可继续查看。${collected.size ? "已收录的原题仍可在错题本查看。" : ""}</p>
        <button type="button" class="study-quiet" data-cancel-removal>取消</button>
        <button type="button" class="study-quiet" data-confirm-removal ${deleting.has(item.id) ? "disabled" : ""}>移入回收站</button></div>` : ""}
      ${removalError ? `<p role="alert">${escape(removalError)}</p>` : ""}
      ${!review && correctionMessages.has(item.id) ? `<p class="study-caption" role="status" tabindex="-1" data-correction-status>${escape(correctionMessages.get(item.id))}</p>` : ""}
      <div class="save-errors">${warning()}</div>
      <header class="study-question">${origin || name ? `<div class="study-question-meta">${origin}${name ? `<span>${name}</span>` : ""}</div>` : ""}
        ${batchSource ? `<h1 class="sr-only" tabindex="-1">原题</h1>
        ${item.question ? `<div class="study-prose question-text">${displayText(titleFor(item), false, {number:batchSource.number})}</div>` : '<p>请对照原图查看题目。</p>'}` : `<div class="student-question" ${review ? `data-turn="${escape(review)}"` : ""}>
        <h1 class="sr-only" tabindex="-1">${name || "你的提问"}</h1>${!review && question && ids.length && item.recognizedQuestion ? '<p class="sr-only">题图识别文字</p>' : ''}<div class="study-prose question-text" ${reviewPractice?.reply ? `data-practice-result="${escape(reviewPractice.id)}"` : ""}>${reviewPractice
          ? (reviewPractice.reply ? markup(reviewPractice.reply) : `<p role="status">${practiceEntry(item).state === "pending" ? (activeMessage(reviewPractice,item.id) || "正在确认进度…") : "这道同类题尚未生成，请返回原题后重试。"}</p>`)
          : displayText(question ? titleFor(item) : item.question || titleFor(item))}</div>
        ${!review && ids.length && item.recognizedQuestion && item.question ? `<div class="study-prose image-note"><small>你的补充</small>${displayText(item.question)}</div>` : ""}</div>`}
        ${!review && !question ? collectAction(item, "") : ""}
        <div class="question-tools">
        ${!review && (canPrepare || practices.some(turn => turn.reply)) ? `<div class="practice-library" data-practice-entry role="group" aria-label="同类题">${practiceLinks(item, canPrepare)}</div><span class="sr-only" data-practice-notice role="status"></span>` : ""}
        ${!review && inBook(item) ? `<div class="mastery" role="group" aria-label="原题掌握程度"><small>掌握程度</small><span class="mastery-options">
        ${[false, true].map(known => `<button data-known="${known}" type="button" aria-pressed="${known === item.known}">${known ? "已熟悉" : "还不会"}</button>`).join("")}</span></div>` : ""}</div></header>
      ${!review && sourceId && records.has(sourceId) ? `<button type="button" class="study-quiet" data-conversation="${escape(sourceId)}" data-source-turn="${escape(item.sourceEventId)}">查看这道题的原对话 ${studyIcon("arrow-right")}</button>` : ""}
      ${!review && sourceId && item.intentPending && !item.events.some(event => event.mode === "solve") ? '<p class="study-caption" role="status">正在解答，原对话的回复会同步到这里。</p>' : ""}
      ${shown.map(event => eventView(item, event, collected.get(event.id), latestGrade)).join("")}
      ${review ? practiceComposer(item, reviewPractice, busy) : composer(item.id, "继续追问", question ? "接着问这道题…" : "接着聊…",
        busy || !solved, "data-follow", question && solved ? questionActions(busy) : "")}
      </div>
      ${withImage ? `<aside class="thread-source" aria-label="对照原图">
        ${batchSource ? `<p class="study-caption">${escape(sourceName(batchSource))}${batchSource.sourcePages?.length ? "" : " · " + escape(transcriptionLabel(batchSource))}</p>
          <section class="source-panel" data-question-source="${escape(item.id)}" aria-label="原题图片"></section>` :
          `<details class="study-picture" data-picture="${escape(item.id)}"><summary>题目原图${ids.length > 1 ? `（${ids.length} 张）` : ""}${studyIcon("chevron-down")}</summary><div class="picture-content"></div></details>`}
      </aside>` : ""}
      </article>`;
    if (formatFailed) {
      const prose = detail.querySelector("[data-pending-format]")?.closest(".study-prose,.student-question");
      if (prose) prose.insertAdjacentHTML("afterend", '<div class="study-retry" role="status">排版暂时无法加载。 <button type="button" data-retry-format class="study-quiet">重试排版</button></div>');
    }
    feedback?.observe(detail, item.id);
    for (const frame of detail.querySelectorAll("[data-turn-photos]")) {
      const turn = shown.find(event => event.id === frame.dataset.turnPhotos);
      attachPictures(frame, turn.imageIds, openPhotos.has(turn.id), turn.mode === "grade" ? "作答图片" : "追问附图");
    }
    if (batchSource) {
      const frame=detail.querySelector('[data-question-source]');
      if (savedViewer?.dataset.questionSource===item.id && savedViewer.childElementCount) frame.replaceWith(savedViewer);
      else if (sourceLayout.matches) mountSource(frame,item);
    } else if (ids.length && !review) {
      const frame = detail.querySelector("details[data-picture]");
      if (originalPictures?.dataset.picture === item.id) frame.replaceWith(originalPictures);
      else { originalPictures = frame; attachPictures(frame, ids, sourceLayout.matches); }
    }
    for (const prose of detail.querySelectorAll("[data-explanation]")) {
      const blocks = Array.from(prose.querySelectorAll("p, li, td, th, .choice-row, :scope > .math-source")).filter(node => !node.querySelector("p, li, td, th"));
      const sourceId = prose.dataset.explanation;
      if (blocks.length > 1) {
        const picker = document.createElement("button");
        picker.type = "button";
        picker.className = "step-picker";
        picker.dataset.pickStep = sourceId;
        picker.setAttribute("aria-expanded", String(pickingStep === sourceId));
        picker.textContent = pickingStep === sourceId ? "收起步骤选择" : "选一段追问";
        picker.disabled = busy;
        prose.after(picker);
        if (pickingStep !== sourceId) continue;
      }
      for (const block of blocks.length ? blocks : [prose]) {
        if (!block.textContent.trim()) continue;
        const ask = document.createElement("button");
        ask.type = "button";
        ask.className = "ask-step";
        ask.dataset.stepOf = prose.dataset.explanation;
        ask.disabled = busy;
        ask.textContent = "问这一步";
        block.append(" ", ask);
      }
    }
    voice.remount();
    if (editing) {
      const field = Array.from(detail.querySelectorAll("textarea[data-draft]")).find(el => el.dataset.draft === focus.dataset.draft);
      field?.focus({ preventScroll: true });
      field?.setSelectionRange(...selection);
    } else if (focusAttribute) {
      const value = CSS.escape(focus.getAttribute(focusAttribute));
      detail.querySelector(`[${focusAttribute}="${value}"]`)?.focus({preventScroll:true});
    }
  }

  function render() {
    watchClassifications();
    renderRecent();
    if (suspended) { deferredView = true; return; }
    if (["book","recap","trash"].includes(view)) renderBook();
    if (view === "detail") {
      if (!stylesReady || waitingForRecord || !records.has(current)) {
        const error = styleLoadFailed ? "页面样式暂时无法读取，请重试。" : syncError;
        waitForPage(detail, review ? "同类练习" : "题目讲解", "正在读取这段对话…", error);
      } else {
        const wasWaiting = Boolean(pendingPage);
        finishPageWait(true);
        renderDetail(records.get(current));
        if (wasWaiting) restorePosition();
      }
    }
  }

  function renderActivity(item, event) {
    if (suspended) { deferredView = true; renderRecent(); return; }
    if (view === "detail" && current === item.id && practiceOf(event) !== review) {
      renderRecent();
      const entry = detail.querySelector("[data-practice-entry]");
      if (entry && event.mode === "practice") {
        updatePracticeLinks(entry, practiceLinks(item, canPreparePractice(item)), detail, item.id, feedback);
        const notice = detail.querySelector("[data-practice-notice]");
        const {practices, state} = practiceEntry(item);
        if (notice) notice.textContent = event.reply ? practiceLabel(practices.findIndex(turn => turn.id === event.id) + 1) + "已生成" :
          state === "retry" ? "" : activeMessage(event) || "同类题正在生成。";
      }
    } else if (view === "detail" && current !== item.id || view === "home") renderRecent();
    else render();
  }

  function moveToEvent(id, focus = false) {
    const target = Array.from(detail.querySelectorAll("[data-turn]")).find(el => el.dataset.turn === id);
    if (!target) return;
    if (focus) {
      target.tabIndex = -1;
      target.focus({preventScroll:true});
    }
    target.scrollIntoView({block: focus ? "start" : "nearest"});
  }

  async function execute(itemId,actionId,{scroll=false,resumeSaved=false,requested=false}={}) {
    if (running.has(actionId)) return;
    const original = records.get(itemId);
    const action = original?.events.find(event => event.id === actionId);
    if (!action || action.reply || leaving || laneRunning(original, laneOf(action))) return;
    if (original.events.some(turn => laneOf(turn) === laneOf(action) && recovering(turn.id) &&
        (turn.id !== actionId || !resumeSaved))) return;
    action.recentRequestedAt = requestTime(action, deliveryIssues.has(actionId) && !resumeSaved);
    if (!resumeSaved) deliveryIssues.delete(actionId);
    running.set(actionId, Date.now());
    queueMessages.set(actionId,"正在确认提交…");
    if (!waitClock) waitClock = window.setInterval(updateWaitTimes, 1000);
    action.error = "";
    if (requested || outbox.has(actionId)) {
      outbox.set(actionId,{recordId:itemId,action:{...action}});
      persistOutbox();
    }
    const saved = save(original, action);
    renderActivity(original, action);
    if (scroll && view === "detail" && current === itemId && practiceOf(action) === review) moveToEvent(actionId);
    let reply;
    let error;
    let interrupted = false;
    try {
      if (!await saved) {
        const writing = saves.get(itemId);
        if (writing?.rejected) {
          if (outbox.delete(actionId)) persistOutbox();
          throw new TutorIssue(writing.error);
        }
        throw new Error("正在等待服务器确认这次提问。");
      }
      if (outbox.delete(actionId)) persistOutbox();
      notifyRecent();
      reply = await modelReply(original, action, userId, (delta, reset) => {
        if (leaving || !tabHasUser(userId) || !running.has(actionId) || action.mode === "practice") return;
        const text = (reset ? "" : partialAnswers.get(actionId) || "") + delta;
        if (text) partialAnswers.set(actionId, text);
        else partialAnswers.delete(actionId);
        if (suspended || view !== "detail" || current !== itemId) { deferredView = suspended; return; }
        const preview = detail.querySelector('[data-answer-preview="' + CSS.escape(actionId) + '"]');
        if (preview) {
          updatePreview(preview, displayText(text, true));
          preview.hidden = !text;
          preview.previousElementSibling.hidden = Boolean(text);
          preview.nextElementSibling.hidden = Boolean(text);
        }
      }, message => setMessage(original, action, message));
    } catch (failure) {
      interrupted = !(failure instanceof TutorIssue);
      error = failure.message;
    }
    partialAnswers.delete(actionId);
    queueMessages.delete(actionId);
    running.delete(actionId);
    if (!running.size) { window.clearInterval(waitClock); waitClock = null; }
    const item = records.get(itemId);
    const event = item?.events.find(turn => turn.id === actionId);
    if (!event || leaving) return;
    if (!event.reply) {
      if (reply) {
        if (reply.recognizedQuestion) {
          item.recognizedQuestion = reply.recognizedQuestion;
          delete reply.recognizedQuestion;
        }
        event.reply = reply;
      }
      else if (interrupted) {
        // Losing the response does not stop the server job. Keep this error in this tab only.
        if (!deliveryIssues.has(actionId)) deliveryIssues.set(actionId, {recordId:itemId, until:Date.now() + ANSWER_TIMEOUT});
        scheduleRecovery();
      } else event.error = error || "暂时无法取回答案。";
      if (!interrupted) {
        deliveryIssues.delete(actionId);
        void save(item, event).then(ok => { if (ok) notifyRecent(); });
      }
    }
    renderActivity(item, event);
    if (view === "detail" && current === itemId) resumePending(item);
    if (!isQuestion(item) || item.intentPending) void refresh();
    else if (event.mode === "grade" && !event.reveal && event.reply &&
        item.events.some(turn => turn.practiceId === event.practiceId && turn.reveal && turn.reply)) {
      // A blind check may replace the reference that the student previously opened.
      const writing = saves.get(itemId)?.done;
      if (writing) await writing;
      if (refreshing) await refreshing;
      if (leaving || !tabHasUser(userId)) return;
      recordsEtag = null;
      await refresh();
    }
  }

  function awaitingDecision(item) {
    item.intentPending = true;
    window.clearTimeout(classificationTimer);
    classificationTimer = null;
    classificationDelay = 800;
  }

  function append(item, mode, fields = {}) {
    const action = { id: newId(), created: Date.now(), mode, ...fields };
    if (laneOccupied(item, laneOf(action)) || item.events.some(event => event.id === action.id)) return false;
    if (mode === "followup" && !isQuestion(item)) awaitingDecision(item);
    action.recentRequestedAt = Date.now();
    item.events.push(action);
    void execute(item.id,action.id,{scroll:mode!=="practice",requested:true});
    return true;
  }

  async function ask(text, attachments, {inBackground = () => false, submissionId = newId(), onQueueWait} = {}) {
    if (leaving || !tabHasUser(userId)) return false;
    const question = String(text ?? "").trim();
    const photos = Array.isArray(attachments) ? attachments : attachments ? [attachments] : [];
    const ids = photos.map(photo => photo?.id);
    if ((!question && !ids.length) || question.length > MAX_TEXT || ids.length > 8 ||
        ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) return false;
    const {response, data} = await requestJSON("/api/questions", {
      method:"POST", headers:{"Content-Type":"application/json", "X-Notebook-User":userId},
      body:JSON.stringify({id:submissionId,question,imageIds:ids})
    }, 30_000, {queueBudget:ANSWER_TIMEOUT, onQueueWait, onReconnect:onQueueWait});
    if (!response.ok || !Array.isArray(data.record?.events)) throw new Error(data.error || "题目暂未保存，请稍后再试。");
    if (leaving || !tabHasUser(userId)) return false;
    const item = records.get(data.record.id) || data.record;
    records.set(item.id, item);
    localChanges.set(item.id, ++sequence);
    updateBookCount();
    if (suspended || inBackground()) resumePending(item);
    else navigate("detail", item.id);
    return true;
  }

  // A tapped selection can disappear before click on touch devices. Keep the
  // passage on its button and discard it whenever the selection changes.
  document.addEventListener("selectionchange", () => {
    if (view !== "detail") return;
    const previous = detail.querySelector(".ask-selection");
    if (previous && previous === document.activeElement) return;
    previous?.remove();
    const selected = document.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return;
    const range = selected.getRangeAt(0).cloneRange();
    const node = range.commonAncestorContainer;
    const prose = (node.nodeType === 1 ? node : node.parentElement)?.closest("[data-explanation]");
    const dock = detail.querySelector(".composer-actions");
    if (!prose || !dock || !detail.contains(prose) || dock.querySelector('[aria-disabled=true]')) return;
    // MathML selections can start midway through an equation. Use the whole
    // formula in that case so a numerator cannot be sent without its denominator.
    for (const math of prose.querySelectorAll(".math-source")) {
      if (!range.intersectsNode(math)) continue;
      if (math.contains(range.startContainer)) range.setStartBefore(math);
      if (math.contains(range.endContainer)) range.setEndAfter(math);
    }
    const passage = stepText(range.cloneContents());
    if (!passage || passage.length > MAX_TEXT - 20) return;
    const ask = document.createElement("button");
    ask.type = "button";
    ask.className = "study-quiet ask-selection";
    ask.dataset.stepOf = prose.dataset.explanation;
    ask.selectedPassage = passage;
    ask.textContent = "引用选中内容";
    ask.onmousedown = event => event.preventDefault();
    dock.prepend(ask);
  });

  detail.addEventListener("click", async e => {
    const item = records.get(current);
    const link = e.target.closest("a[data-open-practice]");
    if (link && item && !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const id = link.dataset.openPractice;
      if (review || !practiceFor(item,id)?.reply) return;
      acknowledge(item.id, item.events.findLast(turn => practiceOf(turn) === id && turn.reply && turn.recentRequestedAt));
      navigate("detail", item.id, id);
      return;
    }
    const btn = e.target.closest("button");
    if (!btn || !item || btn.disabled) return;
    if (btn.hasAttribute("data-camera-follow") || btn.hasAttribute("data-edit-follow-photo")) {
      const form = detail.querySelector("form[data-follow],form[data-grade]");
      if (form) void prepareFollowPhotos(form, [], {camera:btn.hasAttribute("data-camera-follow"), replaceId:btn.dataset.editFollowPhoto});
      return;
    }
    if (btn.hasAttribute("data-pick-follow-photo")) {
      btn.form.querySelector("[data-follow-files]").click();
      return;
    }
    if (btn.hasAttribute("data-remove-follow-photo")) {
      const key = detail.querySelector("[data-draft]")?.dataset.draft;
      const draft = photoDrafts.get(key);
      if (draft && !draft.working) {
        const removed = draft.photos.find(photo => photo.id === btn.dataset.removeFollowPhoto);
        if (removed?.uploaded) void removePicture(removed.id).catch(() => {});
        draft.photos = draft.photos.filter(photo => photo.id !== btn.dataset.removeFollowPhoto);
        draft.notice = "";
        if (draft.cache && removed) {
          draft.cache.order(draft.photos);
          void draft.cache.remove([removed.id]);
        }
        renderDetail(item);
        detail.querySelector("[data-pick-follow-photo]")?.focus({preventScroll:true});
      }
      return;
    }
    if (btn.hasAttribute("data-confirm-turn")) {
      if (!review && item.confirmableTurns?.includes(btn.dataset.confirmTurn)) await correct(item, {turn:btn.dataset.confirmTurn});
      return;
    }
    if (btn.hasAttribute("data-confirm-stage")) {
      const select = btn.closest("[data-stage-of]")?.querySelector("select");
      if (!select?.value) { select?.focus(); return; }
      await correct(item, {stage:select.value, expectedStage:item.classification.stage});
      return;
    }
    if (btn.hasAttribute("data-retry-format")) {
      if (loadingFormat) return;
      btn.textContent = "正在恢复排版…";
      btn.setAttribute("aria-disabled","true");
      formatFailed = false;
      loadFormatter();
      return;
    }
    if (btn.hasAttribute("data-follow-shortcut")) {
      if (review || !isQuestion(item) || !hasSolution(item) || composing || leaving ||
          !tabHasUser(userId) || deleting.has(item.id) || btn.getAttribute("aria-disabled") === "true") return;
      const shortcut = questionShortcuts.find(choice => choice.key === btn.dataset.followShortcut);
      if (shortcut) append(item, "followup", {message:shortcut.message});
      return;
    }
    if (btn.hasAttribute("data-delete-record") && !review) {
      btn.closest("details").open = false;
      confirmRemoval = item.id;
      renderDetail(item);
      detail.querySelector("[data-cancel-removal]")?.focus();
      return;
    }
    if (btn.hasAttribute("data-cancel-removal")) {
      confirmRemoval = null;
      removalError = "";
      renderDetail(item);
      detail.querySelector(".thread-more > summary")?.focus();
      return;
    }
    if (btn.hasAttribute("data-confirm-removal") && confirmRemoval === item.id && !review) {
      btn.disabled = true;
      try {
        await removeRecord(item.id);
        if (!current && view === "detail") {
          navigate(openedFromBook?.route === "#book/review" ? "recap" : isQuestion(item) ? "book" : "home");
          offerRestore(item.id);
        }
      } catch (error) {
        removalError = error.message || "移入回收站未完成，请重试。";
        if (view === "detail" && current === item.id) renderDetail(item);
      }
      return;
    }
    if (btn.hasAttribute("data-view-source")) { showOriginal(item); return; }
    if (btn.hasAttribute("data-return-recap")) { navigate("recap"); return; }
    if (btn.hasAttribute("data-book")) { navigate("book"); void refresh(); }
    if (btn.hasAttribute("data-home")) navigate("home");
    if (btn.dataset.conversation && records.has(btn.dataset.conversation)) {
      const sourceTurn = btn.dataset.sourceTurn;
      navigate("detail", btn.dataset.conversation);
      if (sourceTurn) moveToEvent(sourceTurn, true);
    }
    if (btn.hasAttribute("data-original")) navigate("detail", current);
    if (btn.hasAttribute("data-known")) {
      setKnown(item.id, btn.dataset.known === "true");
      const selector = btn.dataset.feedbackMastery
        ? `[data-feedback-mastery="${CSS.escape(btn.dataset.feedbackMastery)}"]`
        : `.mastery [data-known="${item.known}"]`;
      detail.querySelector(selector)?.focus({ preventScroll: true });
    }
    if (btn.dataset.retry) {
      feedback?.enqueue(item.id, btn.dataset.retry, "manual_retry");
      void execute(item.id,btn.dataset.retry,{requested:true});
    }
    if (btn.hasAttribute("data-new-practice")) void startPractice(item.id);
    if (btn.dataset.switchMode && review) {
      writeDraft("mode-" + review, btn.dataset.switchMode);
      renderDetail(item);
      detail.querySelector("#study-follow")?.focus({preventScroll:true});
    }
    if (btn.hasAttribute("data-drop-quote")) {
      citations.delete(btn.dataset.dropQuote);
      renderDetail(item);
      detail.querySelector("#study-follow")?.focus();
      return;
    }
    if (btn.dataset.pickStep) {
      pickingStep = pickingStep === btn.dataset.pickStep ? null : btn.dataset.pickStep;
      render();
      const id = CSS.escape(btn.dataset.pickStep);
      const target = pickingStep ? detail.querySelector('[data-step-of="' + id + '"]')
        : detail.querySelector('[data-pick-step="' + id + '"]');
      target?.focus({preventScroll: !pickingStep});
      return;
    }
    if (btn.dataset.stepOf) {
      pickingStep = null;
      const source = item.events.find(turn => turn.id === btn.dataset.stepOf);
      if (!source?.reply) return;
      const step = btn.selectedPassage || stepText(btn.parentElement);
      if (!step) return;
      const quote = isQuestion(item) ? sourceQuote(source.reply, step) : null;
      const practiceId = source.practiceId || source.relatedPractice;
      const practice = item.events.find(turn => turn.id === practiceId);
      const context = practice ? "同类练习：" + practice.reply.answer : (isQuestion(item) ? "原题：" : "原来的提问：") + (item.recognizedQuestion || item.question || "图片题");
      const label = isQuestion(item) ? `请讲讲这一步：${step}` : `请展开讲讲这段：${step}`;
      const message = `请用更直白的话解释下面这一步。需要时可以举个例子。\n这一步：${quote || step}\n${context}`;
      const fields = { message:message.length > MAX_TEXT ? label : message, label, relatedPractice:practiceId };
      if (quote && message.length <= MAX_TEXT) fields.stepSource = {eventId:source.id, quote};
      const key = review ? "follow-" + review : item.id;
      if (photoDrafts.get(key)?.working || laneOccupied(item, review || "original")) return;
      if (review) writeDraft("mode-" + review, "follow");
      citations.set(key, {step, fields});
      renderDetail(item);
      detail.querySelector("#study-follow")?.focus({preventScroll:true});
    }
    if (btn.dataset.reveal) {
      const practiceId = btn.dataset.reveal;
      const id = await nextPracticeId(practiceId, "reveal");
      const live = records.get(item.id);
      if (!live || !isQuestion(live) || live.events.some(turn => turn.practiceId === practiceId && turn.reveal)) return;
      append(live, "grade", { id, practiceId, message: "请直接给出这道练习题的参考答案和解题步骤。", reveal:true });
    }
  });

  // On iPadOS/iOS the visual viewport can shrink while the layout viewport stays tall.
  function positionComposer() {
    const viewport = window.visualViewport;
    const active = view === "detail" && document.activeElement?.id === "study-follow";
    const inset = active && viewport?.scale === 1 ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
    detail.style.setProperty("--study-keyboard", Math.round(inset) + "px");
  }
  window.visualViewport?.addEventListener("resize", positionComposer);
  window.visualViewport?.addEventListener("scroll", positionComposer);
  detail.addEventListener("focusin", positionComposer);
  detail.addEventListener("focusout", () => requestAnimationFrame(positionComposer));

  let justComposed = false;
  detail.addEventListener("compositionstart", () => { composing = true; });
  detail.addEventListener("compositionend", () => {
    composing = false;
    justComposed = true;
    setTimeout(() => {
      justComposed = false;
      if (deferredDetail && view === "detail" && records.has(current)) {
        deferredDetail = false;
        renderDetail(records.get(current));
      }
    }, 0);
  });
  detail.addEventListener("keydown", e => {
    if (!e.target.matches("textarea") || e.key !== "Enter" || e.shiftKey || e.isComposing || justComposed || e.keyCode === 229) return;
    const desktop = !navigator.maxTouchPoints && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
    if (!desktop && !e.metaKey && !e.ctrlKey) return;
    e.preventDefault();
    const submit = e.target.form.querySelector("button[type=submit], button:not([type])");
    if (!submit?.disabled) e.target.form.requestSubmit();
  });

  detail.addEventListener("input", e => {
    if (e.target.dataset.draft) {
      writeDraft(e.target.dataset.draft, e.target.value);
      e.target.setCustomValidity("");
    }
  });
  // The manifest is per exercise and tab. Photo bytes share the normal login-cycle cleanup.
  function answerDraft(key) {
    if (photoDrafts.has(key)) return photoDrafts.get(key);
    const cycle = tabUserCycle(userId);
    const active = () => !leaving && isCurrentSession() && cycle && cycle === tabUserCycle(userId);
    const cache = openPhotoDraft(userId, cycle, active, {key:draftPrefix + "answer-photos." + key});
    const draft = {photos:[], cache};
    photoDrafts.set(key, draft);
    if (active() && cache.initial.length) {
      draft.working = true;
      draft.notice = "正在恢复作答图片…";
      void Promise.all(cache.initial.map(async ({id}) => {
        const saved = await cache.read(id);
        if (!saved?.bytes || !saved.prepared) throw new Error();
        const file = new Blob([saved.bytes], {type:saved.type});
        return {id, file, url:await asDataURL(file)};
      })).then(photos => {
        draft.photos = photos;
        draft.notice = "";
      }).catch(() => {
        draft.notice = "作答图片未能恢复，请重新添加。";
      }).finally(() => {
        draft.working = false;
        if (active()) refreshPhotoForm(key);
      });
    }
    return draft;
  }

  function refreshPhotoForm(key) {
    if (!leaving && tabHasUser(userId) && view === "detail" && detail.querySelector("[data-draft]")?.dataset.draft === key && records.has(current)) {
      renderDetail(records.get(current));
    }
  }

  async function prepareFollowPhotos(form, files, {camera = false, replaceId, editSingle = false} = {}) {
    const field = form.querySelector("[data-draft]");
    const key = field.dataset.draft;
    const draft = photoDrafts.get(key) || {photos:[]};
    const replace = replaceId && draft.photos.find(photo => photo.id === replaceId);
    if ((!files.length && !camera && !replace) || draft.working || followEdit || form.querySelector("[data-pick-follow-photo]").disabled) return;
    photoDrafts.set(key, draft);
    if (Number(camera) + files.length + draft.photos.length > 8) {
      draft.notice = "每次最多可添加 8 张图片。";
      refreshPhotoForm(key);
      return;
    }
    draft.working = true;
    draft.notice = "正在处理图片…";
    refreshPhotoForm(key);
    const operation = new AbortController();
    followEdit = operation;
    const active = () => !operation.signal.aborted && !leaving && tabHasUser(userId);
    try {
      draft.notice = "";
      if (camera || replace || editSingle && files.length === 1) {
        const studio = await loadModule(new URL("./photo-studio.js", import.meta.url));
        if (!active()) return;
        const options = {mode:"question", signal:operation.signal};
        const result = camera ? await studio.takePhoto(options) : await studio.editPhoto(replace?.file || files[0], options);
        if (!active() || !result) return;
        files = [result];
      }
      const batch = await preparePictureBatch(files, active, async file => ({...await preparePicture(file), file}));
      if (!batch) return;
      if (replace && batch.photos.length) {
        draft.photos.splice(draft.photos.indexOf(replace), 1, batch.photos[0]);
        if (replace.uploaded) void removePicture(replace.id).catch(() => {});
      } else draft.photos.push(...batch.photos);
      if (draft.cache && batch.photos.length) {
        let saved = draft.cache.order(draft.photos);
        if (replace) void draft.cache.remove([replace.id]);
        for (const photo of batch.photos) {
          if (!await draft.cache.write(photo.id, photo.jpeg, true).catch(() => false)) saved = false;
        }
        if (!saved) batch.failures.push("当前浏览器无法保存图片草稿，请在本页完成作答。");
      }
      draft.notice = batch.failures.join(" ");
    } catch (error) {
      if (active()) draft.notice = error.message || "暂时无法处理图片，请重新选择。";
    } finally {
      followEdit = null;
      draft.working = false;
      refreshPhotoForm(key);
    }
  }
  detail.addEventListener("change", e => {
    if (e.target.matches("[data-follow-files]")) void prepareFollowPhotos(e.target.form, Array.from(e.target.files), {editSingle:true});
  });
  detail.addEventListener("paste", e => {
    const form = e.target.closest("form[data-follow],form[data-grade]");
    const files = Array.from(e.clipboardData?.files || []).filter(file => file.type.startsWith("image/"));
    if (form && files.length) {
      e.preventDefault();
      void prepareFollowPhotos(form, files);
    }
  });

  detail.addEventListener("submit", async e => {
    e.preventDefault();
    const item = records.get(current);
    const field = e.target.querySelector("textarea");
    if (!field || !item || laneOccupied(item, review || "original")) return;
    const key = field.dataset.draft, pid = review;
    const grading = e.target.hasAttribute("data-grade");
    const draft = photoDrafts.get(key);
    if (draft?.working) return;
    const photos = draft?.photos || [];
    const value = field.value;
    const citation = !grading && citations.get(key);
    const prompt = value.trim() || (!grading && photos.length ? "请结合这次的附图帮我看看。" : "");
    const useDefault = citation && !prompt;
    const message = useDefault ? citation.fields.message :
      citation ? `引用这一步：${citation.step}\n${prompt}` : prompt;
    if (message.length > MAX_TEXT) {
      field.setCustomValidity("这段引用和追问太长了，请缩短内容或取消引用。");
      field.reportValidity();
      return;
    }
    if (!message && !photos.length) {
      field.setCustomValidity("先写下一点你的想法。");
      field.reportValidity();
      return;
    }
    if (photos.length) {
      draft.working = true;
      draft.notice = "正在发送附图…";
      refreshPhotoForm(key);
    }
    try {
      for (const [index, photo] of photos.entries()) {
        if (leaving || !tabHasUser(userId)) return;
        if (photo.uploaded) continue;
        try {
          await putPicture(photo.id, photo.url);
          photo.uploaded = true;
        } catch (error) {
          draft.notice = `第 ${index + 1} 张附图上传失败：${error.message || "请重试。"}`;
          return;
        }
      }
      const mode = grading ? "grade" : "followup";
      const fields = grading ? {practiceId:pid} : useDefault ? {...citation.fields} : {label:message};
      if (photos.length) fields.imageIds = photos.map(photo => photo.id);
      if (pid) {
        if (!grading) fields.relatedPractice = pid;
        else fields.assisted = item.events.some(turn => turn.reply && !turn.error &&
          (turn.relatedPractice === pid || (turn.reveal && turn.practiceId === pid)));
        const previous = item.events.findLast(turn => practiceOf(turn) === pid && !turn.reveal);
        const signature = [mode, previous?.id, message];
        if (photos.length) signature.push(fields.imageIds);
        fields.id = await nextPracticeId(pid, JSON.stringify(signature));
      }
      const live = records.get(item.id);
      if (leaving || !tabHasUser(userId) || !live || deleting.has(item.id) || (pid && !isQuestion(live))) return;
      if (append(live, mode, {message, ...fields})) {
        if (readDraft(key) === value) writeDraft(key, "");
        if (grading) writeDraft("mode-" + pid, "");
        citations.delete(key);
        if (draft?.cache) {
          draft.cache.order([]);
          void draft.cache.remove(photos.map(photo => photo.id));
        }
        photoDrafts.delete(key);
        refreshPhotoForm(key);
      }
    } catch (error) {
      if (!draft) throw error;
      draft.notice = error.message || "附图发送失败，请再试一次。";
    } finally {
      if (draft) {
        draft.working = false;
        if (draft.notice === "正在发送附图…") draft.notice = "";
        refreshPhotoForm(key);
      }
    }
  });

  function retrySave(e) {
    const button = e.target.closest("button");
    if (button?.hasAttribute("data-retry-page")) {
      if (styleLoadFailed) { styleLoadFailed = false; prepareStyles(); }
      if (reviewLoadFailed) reviewLoadFailed = false;
      if (view === "trash" && trashError) void loadTrash();
      if (view !== "trash" && (!recordsReady || waitingForRecord)) void refresh();
      render();
      return;
    }
    if (button?.hasAttribute("data-sync")) { void refresh(); return; }
    const id = button?.dataset.saveAgain;
    if (id && saves.has(id)) void flush(id, saves.get(id));
  }
  book.addEventListener("click", retrySave);
  trash.addEventListener("click", retrySave);
  detail.addEventListener("click", retrySave);

  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(viewKey)); } catch {}
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  if (Array.isArray(saved?.positions)) {
    for (const entry of saved.positions.slice(-30)) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && Number.isFinite(entry[1])) positions.set(entry[0], entry[1]);
    }
  }
  updateBookCount();
  if (saved?.bookFilters && typeof saved.bookFilters === "object") bookFilters = saved.bookFilters;
  else if (["all","learning","familiar"].includes(saved?.filter)) bookFilters.filter = saved.filter;
  prepareStyles();
  if (!suspended) readLocation(saved);
  else renderRecent();
  void refresh();
  function restoreRoute() {
    if (suspended || leaving || !tabHasUser(userId)) return;
    if (renderedRoute !== location.hash) readLocation(undefined, true);
    void refresh();
  }
  function suspendView() {
    voice.close();
    if (suspended) return;
    followEdit?.abort();
    rememberPosition();
    suspended = true;
    renderRecent();
  }
  function resumeView({navigating = false} = {}) {
    if (!suspended) return;
    suspended = false;
    if (navigating) {
      skipRememberPosition = true;
      deferredView = false;
      return;
    }
    if (!renderedRoute) readLocation(saved);
    else if (renderedRoute !== location.hash) { readLocation(undefined, true); void refresh(); }
    else if (deferredView) {
      if (waitingForRecord && recordsReady && !syncError) {
        if (!resolveSavedPractice(records.get(current))) readLocation();
      }
      else render();
    }
    deferredView = false;
    renderRecent();
    restorePosition();
  }
  function reconnect() {
    void feedback?.flush();
    if (view === "detail" && current && !suspended) feedback?.observe(detail, current);
    void refresh();
    renderRecent();
    scheduleRecovery();
    if (saves.size || restoreSaves.size) scheduleSaveRecovery();
  }
  window.addEventListener("online", reconnect);
  document.addEventListener("visibilitychange", () => { watchClassifications(); if (!document.hidden) reconnect(); });
  return { ask, restoreRoute, suspendView, resumeView, refresh, openBatch(kind) { navigate(kind); }, openBook() { navigate("book"); void refresh(); }, openHome: () => navigate("home") };
}
