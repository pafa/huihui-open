export const itemKey = row => JSON.stringify([row.page,row.number.trim().normalize("NFKC")]);
// Only compare the most recent packets in this account. Compare positions and JPEG bytes
// in SQLite, never by filename or by size alone. No image blobs cross the JS boundary.
export function matchingPagePlan(store,uid,batch,eligible) {
  const match=store.one(`WITH recent AS (
      SELECT body FROM study_batches WHERE uid=? ORDER BY rowid DESC LIMIT 5
    )
    SELECT json_extract(body,'$.items') AS items FROM recent
    WHERE json_extract(body,'$.status')='ready' AND json_extract(body,'$.kind')=?
      AND json_array_length(body,'$.pages')=?
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) sheet
        LEFT JOIN pictures a ON a.uid=? AND a.id=sheet.value
        LEFT JOIN pictures b ON b.uid=a.uid AND b.id=json_extract(body,'$.pages['||sheet.key||'].pictureId')
        WHERE a.id IS NULL OR b.id IS NULL OR (a.id!=b.id AND (length(a.jpeg)!=length(b.jpeg) OR a.jpeg!=b.jpeg))
      ) LIMIT 1`,uid,batch.kind,batch.pages.length,JSON.stringify(batch.pages.map(p=>p.pictureId)),uid);
  if (!match) return null;
  const items=JSON.parse(match.items||"[]"),n=batch.pages.length;
  // Only the evidence map and original numbers are eligible. Never copy earlier verdicts.
  if (!Array.isArray(items) || !items.length || items.some(row=>!Number.isInteger(row.page) ||
      row.page<1 || row.page>n || !eligible(row) || row.confirmed || row.rechecks?.length)) return null;
  const plan=readPagePlan(previousPagePlan(items,n,n),n);
  return plan?.every(sheet=>sheet.contextPages.length) ? plan : null;
}
// A manifest guides scheduling. Actual question discovery still covers every start page.
export function readPagePlan(raw,pageCount,seed) {
  if (!Array.isArray(raw) || raw.length!==pageCount) return null;
  const sorted=[...raw].sort((a,b)=>a?.page-b?.page);
  let total=0;
  for (let i=0;i<sorted.length;i++) {
    const sheet=sorted[i],page=i+1;
    if (sheet?.page!==page || !Array.isArray(sheet.numbers) || !Array.isArray(sheet.contextPages)) return null;
    const keys=new Set();
    for (const number of sheet.numbers) {
      if (typeof number!=="string" || !number.trim() || number.length>160 || ++total>96) return null;
      const key=itemKey({page,number});
      if (keys.has(key)) return null;
      keys.add(key);
    }
    if (seed?.page===page && !keys.has(itemKey(seed))) return null;
    const refs=sheet.contextPages;
    if (refs.length>pageCount || new Set(refs).size!==refs.length || refs.some(p=>!Number.isInteger(p)||p<1||p>pageCount) ||
      (refs.length && !refs.includes(page))) return null;
    if (seed?.page===page && refs.length && ![...(seed.sourcePages||[]),seed.inkPage||page].every(p=>refs.includes(p))) return null;
  }
  return sorted;
}
export function previousPagePlan(items,oldCount,pageCount) {
  const fresh=Array.from({length:pageCount-oldCount},(_,i)=>oldCount+i+1);
  return Array.from({length:pageCount},(_,i)=>{
    const page=i+1,rows=items.filter(row=>row.page===page),refs=new Set([page,...fresh]);
    const reliable=page<=oldCount && rows.length>0 && rows.every(row=>Array.isArray(row.sourcePages) &&
      row.sourcePages.includes(page) && [...row.sourcePages,row.inkPage].every(p=>Number.isInteger(p)&&p>=1&&p<=oldCount));
    if (reliable) for (const row of rows) for (const ref of [...row.sourcePages,row.inkPage]) refs.add(ref);
    return {page,numbers:rows.map(row=>row.number),contextPages:reliable?[...refs].sort((a,b)=>a-b):[]};
  });
}
export function reviewGroups(pageCount,{compact=false,counts=[],pagePlan=null}={}) {
  const pages=Array.from({length:pageCount},(_,i)=>i+1);
  // A page's encoded size is not evidence of the number of questions on it.
  const weight=p=>1+(pagePlan ? pagePlan[p-1].numbers.length : counts[p-1]||0);
  const context=p=>pagePlan?.[p-1].contextPages.length?pagePlan[p-1].contextPages:pages;
  let targets;
  if (compact) targets=[pages];
  else {
    const weights=[0,0],contexts=[new Set(),new Set()];
    targets=[[],[]];
    for (const page of [...pages].sort((a,b)=>weight(b)-weight(a)||a-b)) {
      const refs=context(page);
      const unseen=lane=>refs.filter(p=>!contexts[lane].has(p)).length;
      const lane=weights[0]===weights[1] && targets.every(t=>t.length) && pagePlan
        ? Number(unseen(1)<unseen(0)) : Number(weights[1]<weights[0]);
      targets[lane].push(page);weights[lane]+=weight(page);
      for (const ref of refs) contexts[lane].add(ref);
    }
    // At most 12 pages. Among equally balanced assignments choose the one that resends the fewest
    // evidence pages. This also lets two new/unmapped sheets share a lane when their weights allow it.
    if (pagePlan && pages.some(page=>context(page).length<pageCount)) {
      const size=1<<pageCount,full=size-1;
      const loads=new Uint16Array(size),refs=new Uint16Array(size),bits=new Uint8Array(size);
      const pageMasks=pages.map(page=>context(page).reduce((mask,p)=>mask|(1<<(p-1)),0));
      const pageWeights=pages.map(weight);
      for (let mask=1;mask<size;mask++) {
        const rest=mask&(mask-1),p=31-Math.clz32(mask^rest);
        loads[mask]=loads[rest]+pageWeights[p];refs[mask]=refs[rest]|pageMasks[p];bits[mask]=bits[rest]+1;
      }
      let bestPeak=Math.max(...weights),bestCost=contexts[0].size+contexts[1].size,best=0;
      for (let mask=1;mask<full;mask+=2) {
        const other=full^mask,peak=Math.max(loads[mask],loads[other]),cost=bits[refs[mask]]+bits[refs[other]];
        if (peak<bestPeak || (peak===bestPeak && cost<bestCost)) {
          best=mask;bestPeak=peak;bestCost=cost;
        }
      }
      if (best) targets=[best,full^best].map(mask=>pages.filter(p=>mask&(1<<(p-1))));
    }
    targets.forEach(group=>group.sort((a,b)=>a-b));
  }
  return targets.filter(group=>group.length).map(targetStartPages=>{
    const attachments=[...new Set(targetStartPages.flatMap(context))].sort((a,b)=>a-b);
    return {start:targetStartPages[0],end:targetStartPages.at(-1),pages:attachments,targetStartPages,
      weight:targetStartPages.reduce((n,p)=>n+weight(p),0),stage:"waiting",attempts:0,due:0,reviewedCount:0,
      ...(pagePlan && {expected:targetStartPages.flatMap(page=>pagePlan[page-1].numbers.map(number=>({page,number})))})};
  });
}
// A skipped number is not necessarily a missing question. Require the reviewer to
// verify the jump against the original, never manufacture a question to fill it.
export function numberGap(numbers) {
  const series=new Map();
  function include(prefix,n) {
    if (!series.has(prefix)) series.set(prefix,new Set());
    series.get(prefix).add(Number(n));
  }
  for (const value of numbers) {
    const label=value.trim().normalize("NFKC").replace(/^(\d{1,3})[.、]?\s*\(\s*(\d{1,3})\s*\)$/,"$1($2)");
    const parsed=/^(?:(\d{1,3})|([0-9]{0,3})\((\d{1,3})\))$/.exec(label);
    if (!parsed) continue;
    // A question represented only by its subparts still occupies its parent number.
    if (parsed[1] || parsed[2]) include("#",parsed[1]||parsed[2]);
    if (parsed[3]) include(parsed[2],parsed[3]);
  }
  return [...series.values()].some(ns=>Math.max(...ns)-Math.min(...ns)+1>ns.size);
}
export function pageCheckFailure(checked,rows,owned,completed=null) {
  if (!Array.isArray(checked) || checked.length!==owned.length) return "page_list";
  const pages=new Set(),listed=new Set();
  for (const sheet of checked) {
    if (!owned.includes(sheet?.page) || pages.has(sheet.page) || !Array.isArray(sheet.numbers) || sheet.numbers.length>96) return "page_list";
    pages.add(sheet.page);
    for (const number of sheet.numbers) {
      if (typeof number!=="string" || !number.trim() || number.length>160) return "page_list";
      const key=itemKey({page:sheet.page,number});
      if (listed.has(key)) return "duplicate_number";
      listed.add(key);
    }
    const numbers=completed?.page===sheet.page ? [...sheet.numbers,completed.number] : sheet.numbers;
    if (sheet.complete===false) return "page_incomplete";
    if (numberGap(numbers) && sheet.jumpVerified!==true) return "number_gap";
  }
  return listed.size===rows.length && rows.every(row=>listed.has(itemKey(row))) ? null : "number_mismatch";
}
export function checksMatch(checked,rows,owned,completed=null) {
  return pageCheckFailure(checked,rows,owned,completed)===null;
}
