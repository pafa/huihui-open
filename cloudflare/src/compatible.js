// Only Worker bindings may select a model or destination. Never forward native credentials.
export function nativeMode(env) {
  return env.HUIHUI_OPEN_PROVIDER === "openai";
}

export function configured(env) {
  if (nativeMode(env)) return Boolean(env.OPENAI_API_KEY);
  return env.HUIHUI_OPEN_PROVIDER === "compatible" && Boolean(chatConfig(env));
}

export function chatConfig(env) {
  // The URL, model and credential have one lifetime. Never mix separate bindings
  // when a deployment switches providers while background work is in flight.
  if (env.HUIHUI_OPEN_PROVIDER !== "compatible" || typeof env.HUIHUI_CHAT_CONFIG !== "string" ||
      env.HUIHUI_CHAT_CONFIG.length > 16384) return null;
  let settings;
  try {
    settings = JSON.parse(env.HUIHUI_CHAT_CONFIG);
  } catch {
    return null;
  }
  if (settings?.HUIHUI_OPEN_PROVIDER !== "compatible" || Object.keys(settings).length !== 4) return null;
  const {HUIHUI_BASE_URL: base, HUIHUI_MODEL: model, HUIHUI_API_KEY: key} = settings;
  if (typeof base !== "string" || base.length > 512 ||
      !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[a-zA-Z0-9._~/-]*)?$/i.test(base) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(base) || /\/chat\/completions\/*$/.test(base) ||
      typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_./:+@-]{0,191}$/.test(model) ||
      typeof key !== "string" || !/^[!-~]{1,4096}$/.test(key)) return null;
  try {
    const url = new URL(base);
    if (!url.hostname || url.port === "0" || url.hostname === "localhost" || url.hostname.startsWith("127.")) return null;
    return {url: base.replace(/\/+$/, "") + "/chat/completions", model, key};
  } catch {
    return null;
  }
}

export function chatPayload(model, instructions, parts, schema, streamImages) {
  if (schema) instructions += "\n只返回符合以下 JSON Schema 的 JSON 对象，不要解释或添加代码围栏。\n" + JSON.stringify(schema);
  const text = parts[0].text;
  const content = parts.length === 1 && !streamImages ? text : [
    {type:"text", text}, ...parts.slice(1).map(p => ({type:"image_url", image_url:{url:p.image_url}})),
  ];
  return {model, messages:[{role:"system", content:instructions}, {role:"user", content}]};
}

// The same subset of JSON Schema as compatible.py. Reject malformed output before grading.
function matches(value, schema) {
  switch (schema.type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value) &&
        schema.required.every(field => Object.hasOwn(value, field)) &&
        Object.entries(value).every(([k, v]) => Object.hasOwn(schema.properties, k) && matches(v, schema.properties[k]));
    case "array": return Array.isArray(value) && value.every(item => matches(item, schema.items));
    case "number": return Number.isFinite(value);
    case "integer": return Number.isInteger(value) && (!schema.enum || schema.enum.includes(value));
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string" && (!schema.enum || schema.enum.includes(value));
    default: return false;
  }
}

export function chatAnswer(result, schema) {
  const choice = result?.choices?.[0], message = choice?.message;
  if (result?.error || ![undefined, null, "stop"].includes(choice?.finish_reason) ||
      message?.role !== "assistant" || message.refusal || typeof message.content !== "string") return null;
  const text = message.content.trim();
  if (!text || (text.isWellFormed && !text.isWellFormed())) return null;
  if (!schema) return text;
  try {
    const fence = /^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i.exec(text);
    const value = JSON.parse(fence ? fence[1] : text);
    return matches(value, schema) ? JSON.stringify(value) : null;
  } catch {
    return null;
  }
}
