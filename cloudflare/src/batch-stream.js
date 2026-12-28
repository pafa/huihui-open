// Accept only direct objects of the schema's top-level items array. Fields may
// contain quotation marks, brackets or JSON-like text from a student's sheet.
const opening = /^\s*\{\s*(?:"title"\s*:\s*"(?:[^"\\\u0000-\u001f]|\\.)*"\s*,\s*)?"items"\s*:\s*\[/u;

export function batchItemStream(report) {
  let prefix="", opened=false, stopped=false, delimiter=false;
  let depth=0, quoted=false, escaped=false, parts=[], size=0;
  return chunk=>{
    if (stopped) return;
    if (!opened) {
      prefix+=chunk;
      const head=opening.exec(prefix);
      if (!head) { if (prefix.length>16000) stopped=true; return; }
      try { JSON.parse(head[0]+"]}"); } catch { stopped=true;return; }
      chunk=prefix.slice(head[0].length);
      prefix="";opened=true;
    }
    const rows=[];
    let begin=0;
    for (let i=0;i<chunk.length;i++) {
      const ch=chunk[i];
      if (!depth) {
        if (/\s/u.test(ch)) continue;
        if (delimiter && ch===",") { delimiter=false;continue; }
        if (delimiter || ch!=="{") { stopped=true;break; }
        begin=i;depth=1;continue;
      }
      if (quoted) {
        if (escaped) escaped=false;
        else if (ch==="\\") escaped=true;
        else if (ch==='"') quoted=false;
      } else if (ch==='"') quoted=true;
      else if (ch==="{" || ch==="[") depth++;
      else if ((ch==="}" || ch==="]") && --depth===0) {
        if (size+i+1-begin>256000) { stopped=true;break; }
        parts.push(chunk.slice(begin,i+1));
        try { rows.push(JSON.parse(parts.join(""))); }
        catch { stopped=true;break; }
        parts=[];size=0;delimiter=true;
      }
    }
    if (depth) {
      const fragment=chunk.slice(begin);
      size+=fragment.length;
      if (size>256000) stopped=true;
      else parts.push(fragment);
    }
    if (rows.length) report(rows);
  };
}
