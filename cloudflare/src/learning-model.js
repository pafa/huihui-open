import {chatAnswer, chatConfig, chatPayload, nativeMode} from "./compatible.js";
import { policy } from "./learning-policy.js";
import { questionBody } from "../../web/question-body.js";
import { HttpError, toBase64 } from "./http.js";
import { responseCode } from "./model-diagnostics.js";
import { imageRequestBody } from "./model-image-stream.js";

const issue = (status, category, message) => Object.assign(new HttpError(status, message), {modelCategory:category});
const invalid = () => issue(502, "invalid_output", "模型返回的回答不完整，请重试。");
const uncertain = error => Object.assign(error, {retryable:true, retryLimit:1});
const abortError = () => uncertain(issue(504, "timeout", "模型回答超时了，请稍后重试。"));
const disconnected = () => uncertain(issue(502, "connection", "模型连接提前中断，请稍后重试。"));

function upstreamError(status, code) {
  if (status === 401) return issue(503, "authentication", "模型服务未能验证会会的身份，请联系管理员。");
  if (status === 403) {
    const message = code === "unsupported_country_region_territory" ? "模型服务不支持当前服务端的访问地区，请联系管理员。" :
      "模型服务拒绝了这次访问。若重试后仍然出现，请联系管理员。";
    return issue(503, "access_denied", message);
  }
  if (status === 429) {
    if (code === "credit_balance_exhausted" || code === "insufficient_quota") {
      return issue(429, "quota", "模型服务的可用额度不足，请联系管理员。");
    }
    if (code === "rate_limit_exceeded") return issue(429, "rate_limit", "模型服务请求过于频繁，请稍后重试。");
    return issue(429, "rate_or_quota", "模型服务当前限流或额度不足，请稍后重试或联系管理员。");
  }
  if (status === 408 || status === 504) return abortError();
  if ([400, 404, 422].includes(status)) return issue(502, "request_rejected", "模型服务未接受当前请求，请联系管理员核对模型、推理档位和输入。");
  return issue(502, "upstream_http", "模型服务暂时未能完成回答，请稍后重试。");
}

function photoPreview() {
  let buffer = "", started = false, finished = false;
  return (delta) => {
    if (finished) return "";
    buffer += delta;
    if (!started) {
      const opening = /^\s*\{\s*"answer"\s*:\s*"/.exec(buffer);
      if (!opening) {
        finished = buffer.length > 64;
        return "";
      }
      started = true;
      buffer = buffer.slice(opening[0].length);
    }
    const match = /^(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*/.exec(buffer);
    let used = match[0].length;
    let text = JSON.parse('"' + match[0] + '"');
    if (/[\uD800-\uDBFF]$/.test(text)) {
      // The next delta can contain the low surrogate of a JSON unicode escape.
      used -= /\\u[\da-fA-F]{4}$/.test(match[0]) ? 6 : 1;
      text = text.slice(0, -1);
    }
    buffer = buffer.slice(used);
    finished = buffer.startsWith('"') || buffer.length > 11;
    return text;
  };
}

async function readStream(response, limit, preview, structured, allowUnphased, attempt) {
  const finalMessages = new Set();
  const decodePhoto = structured ? photoPreview() : null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = response.body.getReader();
  let buffer = "", fields = [], fieldSize = 0, total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw disconnected();
      total += value.byteLength;
      if (total > limit * 8) throw invalid();
      buffer += decoder.decode(value, { stream: true });
      let lineEnd;
      while ((lineEnd = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, lineEnd).replace(/\r$/, "");
        buffer = buffer.slice(lineEnd + 1);
        if (line.startsWith("data:")) {
          const data = line.slice(5).replace(/^ /, "");
          fieldSize += data.length + 1;
          if (fieldSize > limit) throw invalid();
          fields.push(data);
          continue;
        }
        if (line || !fields.length) continue;
        const payload = fields.join("\n");
        fields = [];
        fieldSize = 0;
        if (payload === "[DONE]") throw disconnected();
        const event = JSON.parse(payload);
        if (event.type === "response.completed") return event.response;
        if (["error", "response.failed", "response.incomplete"].includes(event.type)) throw invalid();
        if (event.type === "response.output_item.added") {
          const item = event.item;
          if (item?.type === "message" && item.role === "assistant" &&
              (item.phase === "final_answer" || (allowUnphased && item.phase == null))) finalMessages.add(item.id);
        } else if (event.type === "response.output_text.delta" && finalMessages.has(event.item_id)) {
          if (typeof event.delta !== "string") throw invalid();
          if (event.delta) attempt?.checkpoint?.("firstTextAt");
          const delta = decodePhoto ? decodePhoto(event.delta) : event.delta;
          if (delta) preview(delta);
        }
      }
      if (buffer.length > limit) throw invalid();
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function boundedJSON(response, limit) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, parts = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw invalid();
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(""));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function request(env, path, payload, { timeout, limit, preview, structured, allowUnphased, attempt, readImages }) {
  const chat = nativeMode(env) ? null : chatConfig(env);
  if (nativeMode(env) ? !env.OPENAI_API_KEY : env.HUIHUI_OPEN_PROVIDER !== "compatible" || !chat) {
    throw issue(503, "not_configured", "模型服务尚未配置，请联系管理员。");
  }
  if (chat && attempt?.fields) {
    attempt.fields.model = "compatible";
    attempt.fields.reasoningEffort = null;
  }
  const data = chat ? chatPayload(chat.model, payload.instructions, payload.input[0].content,
    payload.text?.format?.schema, readImages) : payload;
  let started, result, status = 0;
  try {
    const body = readImages ? imageRequestBody(data, readImages) : JSON.stringify(data);
    attempt?.checkpoint?.("requestAt");
    started = Date.now();
    const response = await fetch(chat ? chat.url : "https://api.openai.com/v1/" + path, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeout),
      headers: { Authorization: "Bearer " + (chat ? chat.key : env.OPENAI_API_KEY), "Content-Type": "application/json",
        ...(attempt?.requestKey ? {"Idempotency-Key":attempt.requestKey} : {}) },
      body,
      ...(readImages && {duplex:"half"}),
    });
    status = response.status;
    attempt?.response(response);
    if (response.status !== 200) {
      const diagnostic = {};
      const code = await responseCode(response, diagnostic);
      const error = upstreamError(response.status, code);
      const after = response.headers.get("retry-after");
      const seconds = after == null ? 0 : (/^\d+$/.test(after) ? Number(after) : (Date.parse(after)-Date.now())/1000);
      error.retryAfterMs = Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : 0);
      error.retryable = (error.retryable || error.modelCategory === "rate_limit" || [500,502,503].includes(response.status)) && error.retryAfterMs <= 120000;
      if (response.status === 403 && (diagnostic.noDenialCode || code === "server_is_overloaded") && error.retryAfterMs <= 120000) {
        error.retryable = true;
        error.retryLimit = 1;
      }
      error.providerStatus = response.status;
      error.providerCode = code;
      throw error;
    }
    const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    result = !chat && preview && mime === "text/event-stream"
      ? await readStream(response, limit, preview, structured, allowUnphased, attempt) : await boundedJSON(response, limit);
    attempt?.checkpoint?.("receivedAt");
    return result;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === "TimeoutError" || error.name === "AbortError") throw abortError();
    if (error instanceof SyntaxError) throw invalid();
    throw disconnected();
  } finally {
    if (started != null) env.measure?.({at:started, elapsed:Date.now()-started, model:data.model,
      effort:data.reasoning?.effort, status, stage:attempt?.fields?.stage,
      usage:chat ? {input_tokens:result?.usage?.prompt_tokens, output_tokens:result?.usage?.completion_tokens,
        input_tokens_details:result?.usage?.prompt_tokens_details} : result?.usage,
      responseId:result?.id, pages:readImages?.length ?? payload.input[0].content.filter(p=>p.type==="input_image").length});
  }
}

function content(material, images) {
  return [{ type: "input_text", text: JSON.stringify(material) }, ...images.map(image => ({
    type: "input_image", image_url: typeof image === "string" ? image : "data:image/jpeg;base64," + toBase64(image), detail: "high",
  }))];
}

function finalAnswer(result) {
  if (result?.status !== "completed" || result.error || !Array.isArray(result.output)) throw invalid();
  const parts = [];
  for (const item of result.output) {
    if (!item || typeof item !== "object") throw invalid();
    if (item.type !== "message" || item.role !== "assistant" || (item.phase != null && item.phase !== "final_answer")) continue;
    if (item.status !== "completed" || !Array.isArray(item.content)) throw invalid();
    for (const part of item.content) {
      if (part?.type === "refusal") throw issue(422, "refusal", "模型无法回答这次提问，请调整题目后再试。");
      if (part?.type === "output_text") {
        if (typeof part.text !== "string") throw invalid();
        parts.push(part.text);
      }
    }
  }
  const text = parts.join("").trim();
  if (!text || (text.isWellFormed && !text.isWellFormed())) throw invalid();
  return text;
}

export async function modelOutput(env, instructions, material, images, { schema, preview, effort = "xhigh", structured = false, allowUnphased = false, deadline = Infinity, attempt, streamImages = false } = {}) {
  if (attempt) attempt.pageCount = images.length;
  const body = { model: policy.model, service_tier: "default", reasoning: { effort }, instructions, store: false,
    input: [{ role: "user", content: content(material, streamImages ? [] : images) }] };
  if (schema) body.text = { format: { type: "json_schema", name: "study_output", strict: true, schema } };
  if (preview) body.stream = true;
  // Finish before the 15-minute alarm wall-clock boundary, leaving time to commit a terminal state.
  const timeout = Math.min(865_000, Math.max(1, deadline - Date.now()));
  const result = await request(env, "responses", body, { timeout, limit: policy.responseLimit, preview, structured, allowUnphased, attempt,
    readImages:streamImages ? images : undefined });
  if (!nativeMode(env)) {
    const text = chatAnswer(result, schema);
    if (!text) throw invalid();
    return text;
  }
  return finalAnswer(result);
}

function exerciseText(value) {
  const lines = value.trim().replaceAll("\r\n", "\n").split("\n");
  if (lines.length > 1 && ["题目", "练习题", "同类练习", "迁移练习"].includes(lines[0].replace(/^[ #*:\t：]+|[ #*:\t：]+$/g, ""))) lines.shift();
  return lines.join("\n").trim().split("\n").map(line => line.trimEnd()).join("\n");
}

function exerciseShape(text) {
  return text.normalize("NFKC").toLowerCase().replace(/[0-9]+(?:\.[0-9]+)?/g, "0")
    .replace(/[a-z]+/g, word => word.length === 1 ? "v" : word)
    .replace(/[\s.,，。;；:：!?！？、*\x60$]+/gu, "");
}

function trigrams(characters) {
  const grams = new Set();
  for (let index = 0; index + 2 < characters.length; index++) grams.add(characters.slice(index, index + 3).join(""));
  return grams;
}

const directPattern = new RegExp("^(?:" + policy.directExercisePattern + ")$", "u");
function directExercise(text) {
  const compact = text.normalize("NFKC").toLowerCase().replace(/\s/gu, "");
  const number = /[0-9]+(?:\.[0-9]+)?/g;
  if (directPattern.test(compact) && compact.match(number).every(n => /[1-9]/.test(n))) return compact.replace(number, "#");
  return null;
}

export async function checkPracticeTransfer(env, question, sources, deadline) {
  const proposed = exerciseText(question);
  const shape = exerciseShape(proposed);
  const direct = directExercise(proposed);
  const chars = [...shape], grams = trigrams(chars), similar = [];
  for (const source of new Set(sources)) {
    const original = exerciseText(source);
    if (!original) continue;
    if (proposed === original) throw issue(422, "duplicate_practice", "这道练习和已有题目重复了，请点重试换一道。");
    if (direct && directExercise(original) === direct) throw issue(422, "duplicate_practice", "这道练习只换了题目中的数值，请点重试换一道。");
    const other = exerciseShape(original);
    let score;
    if (shape && shape === other) score = 1;
    else {
      const otherChars = [...other];
      if (Math.min(chars.length, otherChars.length) < Math.max(12, .72 * Math.max(chars.length, otherChars.length))) continue;
      const otherGrams = trigrams(otherChars);
      let common = 0;
      for (const gram of grams) if (otherGrams.has(gram)) common++;
      score = 2 * common / (grams.size + otherGrams.size);
    }
    if (score >= .8) similar.push({ score, source });
  }
  if (!similar.length) return;
  const closest = similar.sort((a, b) => b.score - a.score).slice(0, 3).map(item => item.source);
  const raw = await modelOutput(env, policy.transferInstructions, { candidate: question, similar: closest }, [],
    { schema: policy.transferSchema, effort: "xhigh", deadline });
  const result = decodedObject(raw, policy.transferSchema);
  if (typeof result.newDecision !== "boolean") throw invalid();
  if (!result.newDecision) throw issue(422, "duplicate_practice", "这道练习只换了表面条件，请点重试换一道。");
}

function decodedObject(raw, schema) {
  try {
    const body = JSON.parse(raw);
    if (body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === schema.required.length &&
        schema.required.every(field => Object.hasOwn(body, field))) return body;
  } catch {}
  throw invalid();
}

function requiredText(body, field) {
  const value = body[field];
  if (typeof value !== "string" || !value.trim() || (value.isWellFormed && !value.isWellFormed())) throw invalid();
  return value.trim();
}

export async function generatePractice(env, material, images, { effort, deadline, attempt } = {}) {
  let instructions = policy.teaching + policy.tasks.practice;
  if (images.length) instructions += policy.photo.replace("{count}", String(images.length));
  // A question becomes available only after its self-check and reference have both completed.
  const raw = await modelOutput(env, instructions, material, images, { effort, deadline, attempt, schema: policy.practiceSchema });
  const body = decodedObject(raw, policy.practiceSchema);
  const question = requiredText(body, "question");
  const packet = {
    question,
    referenceAnswer: requiredText(body, "referenceAnswer"),
    gradingCriteria: requiredText(body, "gradingCriteria"),
  };
  const previous = material.previousPracticeQuestions ??
    material.history.filter(turn => turn.role === "assistant" && turn.text.startsWith("同类练习：")).map(turn => turn.text.slice(5));
  await checkPracticeTransfer(env, question, [material.question, ...previous], deadline);
  return packet;
}

function checkedVerdict(body) {
  if (!policy.feedbackSchema.properties.verdict.enum.includes(body.verdict)) throw invalid();
  return body.verdict;
}

export async function assessPractice(env, material, reference, { effort, deadline, attempt, images = [] }) {
  // Keep provisional judgments private until the model confirms the reference fits this answer.
  const raw = await modelOutput(env, policy.groundedGradeInstructions, { ...material, ...reference }, images,
    { effort, deadline, attempt, schema: policy.gradeSchema });
  const body = decodedObject(raw, policy.gradeSchema);
  if (typeof body.needsReview !== "boolean" || typeof body.feedback !== "string") throw invalid();
  const verdict = checkedVerdict(body);
  return body.needsReview ? { needsReview: true } : { needsReview: false, feedback: requiredText(body, "feedback"), verdict };
}

export async function reviewPractice(env, material, { effort, deadline, attempt, images = [] }) {
  const raw = await modelOutput(env, policy.reviewGradeInstructions, material, images,
    { effort, deadline, attempt, schema: policy.reviewSchema });
  const body = decodedObject(raw, policy.reviewSchema);
  return {
    feedback: requiredText(body, "feedback"), verdict: checkedVerdict(body),
    referenceAnswer: requiredText(body, "referenceAnswer"),
    gradingCriteria: requiredText(body, "gradingCriteria"),
  };
}

export async function reply(env, material, images, allowDiscussion, preview, effort, deadline, attempt) {
  if (material.mode === "practice") {
    const packet = await generatePractice(env, material, images, { effort, deadline, attempt });
    return { answer: packet.question, steps: [], tip: "" };
  }
  if (material.mode === "grade") {
    const input = { mode: "grade", action: "grade", practice: material.practice, message: material.message };
    const raw = await modelOutput(env, policy.independentGradeInstructions + policy.gradeRules, input, images,
      { effort, deadline, attempt, schema: policy.feedbackSchema });
    const body = decodedObject(raw, policy.feedbackSchema);
    return { answer: requiredText(body, "feedback"), steps: [], tip: "", verdict: checkedVerdict(body) };
  }
  const transcribe = material.mode === "solve" && images.length > 0;
  let instructions = policy.teaching + policy.tasks[material.mode];
  if (images.length) instructions += policy.photo.replace("{count}", String(images.length));
  if (transcribe) instructions += policy.transcribe + (allowDiscussion ? policy.discuss : "");
  let answer = await modelOutput(env, instructions, material, images, {
    preview, effort, deadline, attempt, structured: transcribe, schema: transcribe ? policy.photoSchema : undefined,
  });
  const result = { steps: [], tip: "" };
  if (transcribe) {
    let decoded;
    try { decoded = JSON.parse(answer); } catch { throw invalid(); }
    if (typeof decoded?.recognizedQuestion !== "string" || typeof decoded.answer !== "string" || !decoded.answer.trim()) throw invalid();
    const recognized = questionBody(decoded.recognizedQuestion.trim());
    if (recognized) result.recognizedQuestion = recognized;
    else if (!allowDiscussion) throw invalid();
    answer = decoded.answer.trim();
  }
  return { ...result, answer };
}

export async function decide(env, text, images, prior) {
  if (!text && !images.length) return "uncertain";
  const spec = policy.intent, material = { current_message: text };
  if (prior) material.previous_context = [...prior].slice(-spec.priorChars).join("");
  if (!nativeMode(env)) {
    const schema = {type:"object", properties:{kind:{type:"string", enum:Object.keys(spec.options)}},
      required:["kind"], additionalProperties:false};
    const rules = spec.instructions + "\n分类含义 " + JSON.stringify(spec.options) + "\n拿不准时选 uncertain。";
    const answer = await modelOutput(env, rules, material, images, {schema, deadline:Date.now()+45000});
    return JSON.parse(answer).kind;
  }
  const choices = Object.entries(spec.options).map(([value, description]) => ({ value, description }));
  const body = { model: spec.model, input: [{ role: "user", content: content(material, images) }],
    questions: [{ type: "choice", name: spec.name, instructions: spec.instructions, choices }] };
  const result = await request(env, "decisions", body, { timeout: 20_000, limit: 64 * 1024 });
  const answer = result?.answers?.[0];
  if (result?.error || result?.answers?.length !== 1 || answer?.name !== spec.name) throw invalid();
  if (answer.type === "refusal") throw new HttpError(422, "服务未能判断这次提问，请重试。");
  const probability = n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  if (answer.type !== "choice" || !Object.hasOwn(spec.options, answer.choice) || !probability(answer.confidence) ||
      !Array.isArray(answer.probabilities) || answer.probabilities.length !== choices.length) throw invalid();
  const values = new Map();
  for (const row of answer.probabilities) {
    if (!row || !Object.hasOwn(spec.options, row.value) || !probability(row.probability) || values.has(row.value)) throw invalid();
    values.set(row.value, row.probability);
  }
  const sum = [...values.values()].reduce((a, b) => a + b, 0), chosen = values.get(answer.choice);
  if (Math.abs(sum - 1) > 0.0151 || chosen < Math.max(...values.values())) throw invalid();
  return Math.min(chosen, answer.confidence) >= spec.threshold ? answer.choice : "uncertain";
}
