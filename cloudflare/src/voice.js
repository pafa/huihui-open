import {nativeMode} from "./compatible.js";
import policy from "../../voice_policy.json" with {type:"json"};
import {Buffer} from "node:buffer";
import {HttpError, toBase64} from "./http.js";
import {pictures} from "./learning-labels.js";

const invalid = () => new HttpError(400, "语音内容无效，请重试。");
const failed = () => new HttpError(502, "语音服务暂时不可用，请稍后重试。");
const formats = new Set(["webm","mp4","ogg","wav"]);
const validText = (s, max) => typeof s === "string" && s.trim() && s.length <= max;

export function voicePayload(action, body, store, uid) {
  if (action === "dictate") {
    if (!formats.has(body.format) || !validText(body.audio, 2800000) ||
        !/^[a-zA-Z0-9+/]+={0,2}$/.test(body.audio)) throw invalid();
    const bytes = Buffer.from(body.audio, "base64");
    if (bytes.length < 64 || bytes.length > 2000000) throw invalid();
    const form = new FormData();
    form.append("model", policy.transcribe);
    form.append("file", new Blob([bytes], {type:"audio/"+body.format}), "speech."+body.format);
    return ["audio/transcriptions",form];
  }
  if (!validText(body.id,64)) throw invalid();
  const item = store.get(uid, body.id);
  if (!item || store.kind(uid,body.id)!=="question" ||
      !item.events.some(t=>t.mode==="solve" && t.reply && !t.error)) {
    throw new HttpError(409,"请先打开已解答的原题。");
  }
  const source = item.batchSource;
  const data = {题面:[item.question,item.recognizedQuestion,source?.currentStatus,
    source?.currentFeedback].filter(Boolean).join("\n").slice(0,1800)};
  if (action === "call") {
    if (!validText(body.sdp,65536) || !/^v=0\r?\n/.test(body.sdp) ||
        !/^m=audio /m.test(body.sdp) || /^m=(?!audio |application )/m.test(body.sdp) ||
        !validText(body.screen,4200)) throw invalid();
    data.屏幕索引 = body.screen;
    const session = {...policy.session, input:[{role:"user",type:"message",
      content:[{type:"input_text",text:JSON.stringify(data)}]}]};
    return ["live/sessions",{session,transport:{type:"webrtc",sdp:body.sdp}}];
  }
  if (!["check","notes"].includes(action) || !validText(body.dialogue,8000)) throw invalid();
  data.通话 = body.dialogue;
  const check = action==="check";
  const original = item.events.find(t=>t.mode==="solve" && t.reply && !t.error);
  if (check && !source?.currentStatus) data.已有解答 = original.reply.answer.slice(0,3200);
  const content = [{type:"input_text",text:JSON.stringify(data)}];
  if (check) for (const bytes of pictures(store,uid,item)) {
    content.push({type:"input_image",detail:"high",image_url:"data:image/jpeg;base64,"+toBase64(bytes)});
  }
  return ["responses",{model:check ? policy.reviewModel : policy.notesModel,store:false,
    reasoning:{effort:check?"high":"low"},max_output_tokens:check?5000:1200,
    instructions:policy[action],input:[{role:"user",content}]}];
}

export function voiceEnabled(env) {
  return nativeMode(env) && typeof env.OPENAI_API_KEY === "string" && /^[!-~]{1,4096}$/.test(env.OPENAI_API_KEY);
}

export class Voice {
  constructor() { this.windows = new Map(); }
  async run(action, body, store, uid, env) {
    if (!Object.hasOwn(policy.limits,action)) throw invalid();
    if (!voiceEnabled(env)) throw new HttpError(503,"尚未配置语音服务，仍可打字提问。");
    const key = uid+"/"+action;
    const now = Date.now();
    const recent = (this.windows.get(key)||[]).filter(at=>now-at<60000);
    if (recent.length>=policy.limits[action]) throw new HttpError(429,"语音使用频繁，请稍后再试。");
    const [path,payload] = voicePayload(action,body,store,uid);
    this.windows.set(key,[...recent,now]);
    const headers = {Authorization:"Bearer "+env.OPENAI_API_KEY};
    const form = payload instanceof FormData;
    if (!form) headers["Content-Type"]="application/json";
    const response = await fetch("https://api.openai.com/v1/"+path,{
      method:"POST",headers,body:form?payload:JSON.stringify(payload),redirect:"manual",
      signal:AbortSignal.timeout(action==="check"?75000:30000)
    });
    if (response.status===429) throw new HttpError(429,"语音服务繁忙，请稍后再试。");
    if (!response.ok) throw failed();
    const result = await response.json();
    if (action==="call") {
      if (!result.transport?.sdp?.startsWith("v=0")) throw failed();
      return {sdp:result.transport.sdp};
    }
    if (!form && result.status!=="completed") throw failed();
    const text = form ? result.text : result.output?.filter(m=>m.type==="message" && m.role==="assistant" &&
      (!m.phase||m.phase==="final_answer")).flatMap(m=>m.content.filter(p=>p.type==="output_text").map(p=>p.text)).join("");
    if (typeof text!=="string") throw failed();
    return {text:text.trim()};
  }
}
