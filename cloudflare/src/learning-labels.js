import { policy } from "./learning-policy.js";
import { modelOutput } from "./learning-model.js";
import { HttpError } from "./http.js";
import { pictureIds } from "./notebook.js";
export { pictureIds };

const labels = policy.labels;
export const pageLabelLimit = labels.pageLimit;
const rx = Object.fromEntries(Object.entries(labels.patterns).map(([k, v]) => [k, new RegExp(v, "u")]));
const allSources = new RegExp(labels.patterns.SOURCE_PATTERN, "gu");
const titleWords = new RegExp(labels.patterns.TITLE_TOKEN, "gu");
const norm = text => text.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
const words = text => text.match(allSources) || [];

export function pictures(store, uid, item) {
  return pictureIds(item).map(id => {
    const image = store.picture(uid, id);
    if (!image) throw new HttpError(409, "原题图片不完整，请检查原图后重试。");
    const n = image.byteLength;
    if (n < 5 || n > 1_100_000 || image[0] !== 255 || image[1] !== 216 || image[2] !== 255 ||
        image[n - 2] !== 255 || image[n - 1] !== 217) throw new HttpError(400, "无法读取这张 JPEG 图片，请重新选择。");
    return image;
  });
}

export function classifyMaterial(item) {
  const text = { "题目": item.question, "识别题面": item.recognizedQuestion || "" };
  // Never infer the student's grade from an editable assignment title or a profile.
  const heading = item.batchSource?.paperHeading;
  if (typeof heading === "string" && !/[\r\n\v\f\u0085\u2028\u2029]/u.test(heading) &&
      clearHeading({"卷头":heading},false)) text["卷头"] = heading;
  return text;
}

export function clearHeading(material, photos) {
  const titles = new Set(), stages = new Set(), grades = new Set();
  let hasSource = false;
  for (const [key, value] of Object.entries(material)) {
    if (typeof value !== "string" || rx.SOURCE_DOUBT.test(norm(value))) return false;
    let start = true, preceding = "";
    for (const raw of value.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/u)) {
      let line = norm(raw).replace(/^[#*]+|[#*]+$/g, "");
      if (!line) continue;
      for (const word of words(line)) {
        const [stage, grade] = labels.markers[word];
        stages.add(stage);
        if (grade) grades.add(grade);
      }
      const page = rx.IMAGE_HEADING.exec(line);
      if (page) {
        line = line.slice(page[0].length).replace(/^:+/, "");
        if (photos && key === "识别题面") { start = true; preceding = ""; }
        if (!line) continue;
      }
      const marker = rx.SOURCE_HEADING.exec(line);
      if (marker) line = line.slice(marker[0].length);
      const title = line.split(":", 1)[0].replace(/^[【】\[\]*]+|[【】\[\]*]+$/g, "");
      if (title && title.length <= 76 && !rx.QUESTION_NUMBER.test(title) && !rx.NARRATED_TITLE.test(title) && !title.replace(titleWords, "")) {
        const named = words(title).some(word => !["高级中学", "初级中学"].includes(word));
        if (rx.PAPER_WORD.test(title) && (named || (start && preceding))) {
          titles.add(named ? title : preceding + title);
          if (start && (key === "卷头" || key === (photos ? "识别题面" : "题目"))) hasSource = true;
        } else if (start && !marker && title === line && !rx.PAPER_WORD.test(title)) {
          if (named) preceding = title;
          continue;
        }
      }
      start = false;
    }
  }
  return hasSource && titles.size === 1 && stages.size === 1 && grades.size <= 1;
}

function sourceHeaders(material, photoCount) {
  const headers = [];
  for (const [field, text] of Object.entries(material)) {
    const image = field === "识别题面";
    let page = image && photoCount === 1 ? 1 : 0, start = true, preceding = "";
    for (const raw of text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/u)) {
      let line = norm(raw).replace(/^[#*]+|[#*]+$/g, "");
      if (!line) continue;
      const marker = image && rx.IMAGE_HEADING.exec(line);
      if (marker) {
        const [number] = marker[0].match(/\d+|[一二三四五六七八]/u);
        page = number.length === 1 ? (/^[0-9]/.test(number) ? Number(number) : "一二三四五六七八".indexOf(number) + 1) : 0;
        start = true; preceding = "";
        line = line.slice(marker[0].length).replace(/^:+/, "");
        if (!line) continue;
      }
      const title = line.replace(rx.SOURCE_HEADING, "").split(":", 1)[0].replace(/^[【】\[\]*]+|[【】\[\]*]+$/g, "");
      if (!title || [...title].length > 76 || rx.NARRATED_TITLE.test(title) || rx.QUESTION_NUMBER.test(title) || title.replace(titleWords, "")) {
        start = false; continue;
      }
      const audience = words(title).some(word => !["高级中学", "初级中学"].includes(word));
      if ((rx.PAPER_WORD.test(title) || /练习|周练|复习/u.test(title)) && (audience || (start && preceding))) {
        headers.push({ field: start ? field : "", page, title: audience ? title : preceding + title });
        start = false; preceding = "";
      } else if (start && audience) preceding = title;
    }
  }
  return headers;
}

function stageEvidence(value, material, photoCount) {
  const { stageBasis, stage, grade, plausibleStages } = value;
  if (!labels.bases.includes(stageBasis) || typeof value.stageQuote !== "string" || !Array.isArray(plausibleStages) ||
      plausibleStages.some(s => !labels.stages.includes(s))) throw new Error("学段依据格式无效。");
  const quote = norm(value.stageQuote);
  const unknown = { stage: "不确定", grade: "", stageBasis: "undetermined" };
  const citation = value.stageQuote.trim();
  if (stageBasis === "undetermined" || !quote || [...citation].length > 96 || !plausibleStages.length || plausibleStages.some(s => s !== stage)) return unknown;
  const headers = sourceHeaders(material, photoCount);
  const audiences = headers.flatMap(({title}) => words(title).filter(word => !["高级中学", "初级中学"].includes(word)).map(word => labels.markers[word]));
  if (audiences.some(([s]) => s !== stage) || new Set(audiences.map(([,g]) => g).filter(Boolean)).size > 1 ||
      Object.values(material).some(part => rx.SOURCE_DOUBT.test(norm(part)))) return unknown;
  const inText = Object.entries(material).some(([key,part]) => key!=="卷头" && norm(part).includes(quote));
  if (stageBasis === "curriculum") return inText && !words(quote).length ?
    { stage, grade: "", stageBasis, stageQuote: citation } : unknown;
  const image = stageBasis === "source_image";
  const page = value.stageImage ?? 0;
  if (!Number.isInteger(page) || (image ? page < 1 || page > photoCount : page !== 0) ||
      !headers.some(h => (image ? h.field==="识别题面" : ["题目","卷头"].includes(h.field)) &&
        h.page === page && h.title.includes(quote))) return unknown;
  const named = words(quote).map(word => labels.markers[word]);
  if (!named.length || named.some(([s]) => s !== stage)) return unknown;
  const grades = named.map(([, g]) => g).filter(Boolean);
  return { stage, grade: grades.length && grades.every(g => g === grade) ? grade : "", stageBasis, stageQuote: citation, ...(image ? {stageImage: page} : {}) };
}

function checkedLabels(value,material,photoCount) {
  if (!value || Object.entries(labels.choices).some(([key, choices]) => !choices.includes(value[key])) ||
      (value.grade && !labels.grades[value.stage].includes(value.grade)) || !Array.isArray(value.topics) ||
      value.topics.some(t => typeof t !== "string" || !t.trim() || [...t.trim()].length > 36)) throw new Error("分类结果无效。");
  const result = { subject: value.subject, track: value.track, ...stageEvidence(value, material, photoCount),
    topics: [...new Set(value.topics.map(t => t.trim()))].slice(0, 4) };
  if (typeof value.studyNote === "string" && value.studyNote.trim() && [...value.studyNote.trim()].length <= 320) result.studyNote = value.studyNote.trim();
  return result;
}

export async function classify(env, material, photos, deadline) {
  const answer = await modelOutput(env, labels.instructions, material, photos, {
    schema: labels.schema, effort: clearHeading(material, photos.length > 0) ? "high" : "xhigh", deadline,
  });
  return checkedLabels(JSON.parse(answer),material,photos.length);
}

export async function classifyPage(env, group, photos, deadline) {
  const items=group.map(({material,number},i)=>({...material,key:String(i),number}));
  const answer=await modelOutput(env,labels.instructions+labels.pageInstructions,{items},photos,{
    schema:labels.pageSchema,effort:group.every(row=>clearHeading(row.material,photos.length>0))?"high":"xhigh",deadline,
  });
  const rows=JSON.parse(answer)?.items;
  if (!Array.isArray(rows)) throw new SyntaxError("整页分类结果无效。");
  return items.map(({key,number},i)=>{
    const matches=rows.filter(row=>row?.key===key);
    if (matches.length!==1 || matches[0].number!==number) return null;
    try { return checkedLabels(matches[0],group[i].material,photos.length); }
    catch { return null; } // Only retry incomplete rows, each with its own photo context.
  });
}

export function intentEvidence(item, eid) {
  if (!eid) {
    try { return { text: [...new Set([item.question, item.recognizedQuestion].filter(Boolean))].join("\n"),
      ids: pictureIds(item), prior: "" }; }
    catch { return { text: "", ids: [], prior: "" }; }
  }
  let prior = item.question;
  for (const turn of item.events) {
    const message = [turn.message, turn.label].find(s => typeof s === "string" && s.trim())?.trim() || "";
    if (turn.id === eid) return { text: message, ids: pictureIds(turn), prior };
    if (turn.mode === "followup" && message) prior = message;
  }
  return { text: "", ids: [], prior: "" };
}
