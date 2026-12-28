import { createHash } from "node:crypto";
import { policy } from "./learning-policy.js";

// Only these static reasons may enter attempt logs, alerts or feedback to the model.
export const validationLabels = new Map(Object.entries({
  envelope:"整份结果结构不完整", item_fields:"小问字段或页码无效", duplicate_number:"同页题号重复",
  source_pages:"题干来源页不符", calculation:"精确验算无法完成", first_item:"首题证据不完整",
  inventory:"未覆盖已知小问", evidence:"需核对完整原页", page_list:"逐页清单格式错误",
  page_incomplete:"未能确认整页完整", number_gap:"存在未经确认的跳号", number_mismatch:"清单与结果题号不符",
  item_mismatch:"未能对应原题"
}));
const providerCodes = new Set([
  "invalid_api_key", "insufficient_permissions", "unsupported_country_region_territory",
  "model_not_found", "context_length_exceeded", "insufficient_quota", "credit_balance_exhausted",
  "rate_limit_exceeded", "server_is_overloaded",
]);
const edgeCodes = new Set(["1003", "1009", "1014", "1015", "1020", "1024", "1027", "1042", "1101", "1102"]);
const loggedCategories = new Set(["invalid_output", "timeout", "authentication", "access_denied", "quota", "rate_limit",
  "rate_or_quota", "request_rejected", "upstream_http", "not_configured", "connection", "refusal", "duplicate_practice"]);
export function errorCategory(error) {
  return loggedCategories.has(error?.modelCategory) ? error.modelCategory : "internal";
}
const requestId = /^(?:req[_-])?(?:[a-f0-9]{16,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const rayId = /^([a-f0-9]{16})(?:-[A-Z]{3})?$/i;

// This is one terminal student action. Model calls, including grading review, use ModelAttempt separately.
export function logLearningUsage(uid, action, accepted, failed = false) {
  if (!["solve", "followup", "practice_generated", "practice_submitted", "solution_viewed"].includes(action) ||
      !Number.isSafeInteger(accepted) || accepted <= 0) return;
  const accountRef = createHash("sha256").update("huihui.account_usage.v1:" + uid).digest("hex").slice(0, 24);
  console.log({ message: "huihui.learning_usage", accountRef, action,
    outcome: failed ? "failure" : "success", durationMs: Math.max(0, Date.now() - accepted) });
}

// Only fixed machine codes may leave this function. Error messages, headers and bodies can contain student text or credentials.
export async function responseCode(response, diagnostic = {}) {
  const edge = response.headers.get("cf-error-type");
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const json = mime === "application/json" || mime === "application/problem+json";
  const plain = mime === "text/plain" && response.headers.get("server")?.toLowerCase() === "cloudflare";
  if (edgeCodes.has(edge) || (!json && !plain) || Number(response.headers.get("content-length")) > 8192) {
    void response.body?.cancel().catch(() => {});
    return edgeCodes.has(edge) ? "cf_" + edge : null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  // An error body must not delay an already rejected student request.
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 250);
  try {
    const decoder = new TextDecoder();
    let size = 0, raw = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) return null;
      raw += decoder.decode(value, {stream:true});
    }
    raw += decoder.decode();
    if (plain) {
      const code = /^error code:\s*(\d{4})$/i.exec(raw.trim())?.[1];
      return edgeCodes.has(code) ? "cf_" + code : null;
    }
    const body = JSON.parse(raw);
    const code = body?.error?.code;
    // Distinguish an empty provider code from an explicit but unrecognised denial.
    diagnostic.noDenialCode = body?.error != null && typeof body.error === "object" &&
      !Array.isArray(body.error) && (code == null || code === "") &&
      [null, undefined, "", "server_error"].includes(body.error.type) && !body.error_code && !edge;
    if (providerCodes.has(code)) return code;
    const cf = String(body?.error_code);
    return body?.cloudflare_error === true && edgeCodes.has(cf) ? "cf_" + cf : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

export class ModelAttempt {
  constructor(job, mode, reasoningEffort, stage) {
    this.started = Date.now();
    this.times = {startedAt:this.started};
    this.requestKey = createHash("sha256").update(JSON.stringify(["huihui.model_request.v1", job.uid, job.rid, job.eid,
      job.stamp, stage || mode])).digest("hex");
    this.fields = {
      message: "huihui.model_attempt", mode, model: policy.model, reasoningEffort,
      eventRef: createHash("sha256").update(JSON.stringify(["huihui.model_attempt.v1", job.uid, job.rid, job.eid])).digest("hex").slice(0,24),
      attempt: job.generation, upstreamStatus: null, firstVisibleMs: null,
    };
    if (stage) this.fields.stage = stage;
  }

  checkpoint(name) {
    if (this.times[name] != null) return;
    this.times[name] = Date.now();
    this.writeTiming();
  }

  writeTiming() {
    this.onTiming?.({...this.times, attempt:this.fields.attempt, stage:this.fields.stage || this.fields.mode,
      group:this.group, pages:this.pageCount, status:this.fields.upstreamStatus, outcome:this.fields.outcome,
      category:this.fields.errorCategory, validation:this.fields.validation, code:this.fields.upstreamCode,
      ...(this.fields.outcome==="failure" && {requestId:this.fields.upstreamRequestId,rayId:this.fields.upstreamRayId})});
  }

  response(response) {
    this.fields.upstreamStatus = response.status;
    this.checkpoint("headersAt");
    const id = response.headers.get("x-request-id");
    if (id && requestId.test(id)) this.fields.upstreamRequestId = id;
    const ray = rayId.exec(response.headers.get("cf-ray") || "");
    if (ray) this.fields.upstreamRayId = ray[1];
  }

  visible() {
    this.checkpoint("visibleAt");
    this.fields.firstVisibleMs ??= Math.max(0, Date.now() - this.started);
  }

  finish(error) {
    const fields = this.fields;
    fields.durationMs = Math.max(0, Date.now() - this.started);
    fields.outcome = error ? "failure" : "success";
    if (error) {
      fields.errorCategory = errorCategory(error);
      if (fields.errorCategory==="invalid_output" && validationLabels.has(error.validation)) fields.validation=error.validation;
      const code = error.providerCode;
      if (providerCodes.has(code) || (typeof code === "string" && code.startsWith("cf_") && edgeCodes.has(code.slice(3)))) {
        fields.upstreamCode = code;
      }
    }
    this.checkpoint("finishedAt");
    console.log(fields);
  }
}
