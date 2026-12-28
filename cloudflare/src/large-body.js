import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const CHUNK = 512 * 1024;
const MARK = '{"$huihuiLargeBody":"';
const digest = value => createHash("sha256").update(value).digest("hex");
const begin = value => typeof value === "string" && value.startsWith(MARK);
const first = (text,n) => typeof text === "string" ? [...text.slice(0,n*2)].slice(0,n).join("") : "";

export function* splitBytes(bytes) {
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    yield bytes.subarray(offset, offset + CHUNK);
  }
}

// Native triggers and the trash summary only query these fields. The complete UTF-8 string stays in chunks.
// A digest distinguishes long OCR strings with the same visible prefix for legacy material-change triggers.
function summary(text, hash) {
  const item=JSON.parse(text), label=item.classification;
  const result={$huihuiLargeBody:hash,question:first(item.question?.trimStart(),180),
    created:item.created,known:item.known,imageIds:item.imageIds,
    sourceConversationId:item.sourceConversationId,sourceEventId:item.sourceEventId};
  if (item.recognizedQuestion != null) {
    const ocr=item.recognizedQuestion;
    result.recognizedQuestion=typeof ocr==="string" && ocr.length>700 ?
      (ocr.trim() ? first(ocr.trimStart(),180)+digest(ocr) : "") : ocr;
  }
  if (label) result.classification={subject:label.subject,stageBasis:label.stageBasis};
  return JSON.stringify(result);
}

export class LargeBodies {
  constructor(sql) {
    this.sql=sql;
    sql.exec("CREATE TABLE IF NOT EXISTS huihui_body_chunks(uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,"+
      "rid TEXT NOT NULL,hash TEXT NOT NULL,part INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(uid,rid,hash,part))");
  }

  stored(uid,rid,text) {
    if (!begin(text) && Buffer.byteLength(text) <= 2_000_000) return text;
    const bytes=Buffer.from(text), hash=digest(bytes);
    let part = 0;
    for (const chunk of splitBytes(bytes)) {
      this.sql.exec("INSERT OR IGNORE INTO huihui_body_chunks(uid,rid,hash,part,bytes) VALUES(?,?,?,?,?)",
        uid,rid,hash,part++,chunk);
    }
    return summary(text,hash);
  }

  text(uid,rid,stored) {
    if (!begin(stored)) return stored;
    const hash=JSON.parse(stored).$huihuiLargeBody;
    const parts=[];
    for(const row of this.sql.exec("SELECT bytes FROM huihui_body_chunks WHERE uid=? AND rid=? AND hash=? ORDER BY part",uid,rid,hash)) {
      parts.push(Buffer.from(row.bytes));
    }
    const body=Buffer.concat(parts);
    if (!parts.length || digest(body)!==hash) throw Error("长对话数据不完整。");
    return body.toString("utf8");
  }

  sweep(uid,rid) {
    this.sql.exec("DELETE FROM huihui_body_chunks WHERE uid=? AND rid=? AND hash NOT IN ("+
      "SELECT COALESCE(json_extract(body,'$.$huihuiLargeBody'),'') FROM records WHERE uid=? AND id=? UNION ALL "+
      "SELECT COALESCE(json_extract(body,'$.$huihuiLargeBody'),'') FROM trashed_records WHERE uid=? AND id=?)",uid,rid,uid,rid,uid,rid);
  }
}
