// Authenticated, server-rendered operations UI. Student text is always emitted as text.
import { validationLabels } from "./model-diagnostics.js";
import { publicHeaders } from "./http.js";

const base = "/ops/activity";
const actions = {
  login:"登录", active:"使用会会", solve:"提问解题", followup:"追问", practice_generated:"生成同类题",
  practice_submitted:"提交练习", solution_viewed:"查看解答", mastery:"更新掌握状态", review:"错题复习",
  batch_exam:"整理考卷", batch_homework:"批改作业", rate_limit:"触发限流"
};
const statuses = {pending:"进行中", success:"已完成", failed:"失败"};
const reasons = {
  authentication:"模型身份验证失败", region_restricted:"模型服务地区限制",access_denied:"模型访问受限", not_configured:"模型配置缺失",
  quota:"额度不足", rate_limit:"请求过于频繁", rate_or_quota:"速率或额度受限", invalid_output:"回答格式异常",
  timeout:"处理超时", upstream_http:"模型服务异常", connection:"连接中断", request_rejected:"请求被拒绝",
  refusal:"模型未作答", duplicate_practice:"练习题重复", internal:"服务内部错误", worker_restart:"服务重启", queue_full:"队列已满"
};
const filters = ["day","accountRef","action","status"];
const learningActions = new Set(["solve","followup","practice_generated","practice_submitted","solution_viewed"]);
const dateTime = new Intl.DateTimeFormat("zh-CN", {timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});
const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
function time(value,plain=false) {
  if (!Number.isFinite(value) || value <= 0) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return plain?dateTime.format(date):'<time datetime="'+date.toISOString()+'">'+dateTime.format(date)+'</time>';
}
function elapsed(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "";
  if (milliseconds < 1000) return "不足 1 秒";
  const seconds = Math.round(milliseconds/1000);
  return seconds < 60 ? seconds+" 秒" : Math.floor(seconds/60)+" 分 "+seconds%60+" 秒";
}
function urlFor(url, changes, keep = filters) {
  const params = new URLSearchParams();
  for (const key of keep) if (url.searchParams.get(key)) params.set(key,url.searchParams.get(key));
  for (const [key,value] of Object.entries(changes)) if (value) params.set(key,String(value));
  return escape(base+(params.size?"?"+params:""));
}
function pill(status) {
  return '<span class="pill '+({pending:"pending",success:"success",failed:"failed"}[status] || "unknown")+'">'+escape(statuses[status] || "状态未知")+'</span>';
}
function select(name, label, all, values, selected) {
  const opts = [["",all],...values].map(([value,text])=>'<option value="'+escape(value)+'"'+(value===selected?' selected':'')+'>'+escape(text)+'</option>').join("");
  return '<label>'+label+'<select name="'+name+'" aria-label="'+label+'">'+opts+'</select></label>';
}
function filterForm(accounts, url) {
  const p = url.searchParams;
  const students = accounts.map(a=>[a.accountRef,a.accountName]);
  return '<form class="filters" action="'+base+'" method="get">'+
    '<label>发起日期<input type="date" name="day" value="'+escape(p.get("day"))+'"></label>'+
    select("accountRef","学生","全部学生",students,p.get("accountRef"))+
    select("action","动作","全部动作",Object.entries(actions),p.get("action"))+
    select("status","结果","全部结果",Object.entries(statuses),p.get("status"))+
    '<div class="filter-actions"><button type="submit">筛选</button>'+
    (filters.some(f=>p.get(f))?'<a href="'+base+'">清除</a>':'')+'</div></form>';
}
function tags(item) {
  return [item.subject,...(item.topics || [])].filter(Boolean).map(escape).join(" · ");
}
function receiptSummary(row) {
  const op=row.operation;
  if (!op) return "";
  const stages=[];
  if (row.status==="pending") stages.push(op.firstOutputAt?"已开始输出":"等待首次输出");
  if (row.status==="success") stages.push(op.answerVisible?"浏览器已显示":"显示情况未知");
  if (row.status==="success" && op.recovered) stages.push("重试后恢复");
  if (op.manualRetry) stages.push("学生手动重试");
  return stages.length?'<small>'+stages.join(" · ")+'</small>':'';
}
function activityOverview(listing,url,now) {
  // A page of activities is not a daily aggregate. Each event reference represents
  // one action, even when the server attempted it several times.
  const rows = [...new Map((listing.items || []).map(row=>[row.ref,row])).values()];
  if (!rows.length) return "";
  const failures = rows.filter(row=>row.status==="failed");
  const completed = rows.filter(row=>row.status==="success" &&
    (learningActions.has(row.action) || row.action==="batch_exam" || row.action==="batch_homework"));
  const recovered = completed.filter(row=>row.operation?.recovered);
  const missing = completed.some(row=>row.operation?.recovered==null);
  const pending = rows.filter(row=>row.status==="pending");
  const knownTime = row=>Number.isFinite(row.acceptedAt) && row.acceptedAt>0 && row.acceptedAt<=now;
  const times = rows.filter(knownTime).map(row=>row.acceptedAt);
  const coverage = times.length===rows.length ?
    time(Math.min(...times))+(rows.length===1?"":" 至 "+time(Math.max(...times))) : "发起时间不完整";
  const oldest = pending.every(knownTime) && pending.sort((a,b)=>a.acceptedAt-b.acceptedAt)[0];
  const detail = (row,label)=>'<a href="'+urlFor(url,{ref:row.ref},[...filters,"cursor"])+'">'+label+'</a>';
  const count = items=>items.length+" 条";
  const first = (row,value,kind)=>'<a href="#event-'+encodeURIComponent(row.ref)+'" aria-label="'+kind+' '+value+'，查看本页首条">'+value+'</a>';
  const recovery = missing ? (recovered.length?"至少 "+count(recovered):"未知") : count(recovered);
  return '<section class="box overview" aria-label="本页概况"><dl>'+
    entry("失败待排查",failures.length?first(failures[0],count(failures),"失败"):count(failures))+
    entry("重试后恢复",recovered.length?first(recovered[0],recovery,"重试后恢复"):recovery)+
    entry("在途最久",!pending.length?"暂无":oldest?detail(oldest,elapsed(now-oldest.acceptedAt)):"未知")+
    '</dl><p class="muted">本页 '+count(rows)+' · '+coverage+'</p>'+
    (oldest?'<p>在途 '+count(pending)+' · '+escape(oldest.accountName || "未知学生")+' · '+escape(actions[oldest.action] || "其他活动")+
      ' · 截至 '+time(now)+'</p>':'')+
    (missing?'<p class="muted">部分任务缺少恢复记录。</p>':'')+'</section>';
}
function itemList(listing,url) {
  const items = listing.items || [];
  if (!items.length) {
    const filtered = filters.some(f=>url.searchParams.get(f));
    return '<p class="empty">'+(filtered?'当前筛选下没有活动。 <a href="'+base+'">查看全部活动</a>':'暂无活动记录。')+'</p>';
  }
  const rows = items.map(row=>{
    const action = actions[row.action] || "其他活动";
    const hint = tags(row);
    const label = [action,row.accountName,time(row.acceptedAt || row.at,true)].filter(Boolean).join(" · ");
    return '<tr id="event-'+escape(row.ref)+'"><td class="when">'+time(row.acceptedAt || row.at)+'</td><td class="who">'+escape(row.accountName || "未知学生")+'</td>'+
      '<td class="what"><a href="'+urlFor(url,{ref:row.ref},[...filters,"cursor"])+'" aria-label="'+escape(label)+'">'+escape(action)+'</a>'+
      (hint?'<small>'+hint+'</small>':'')+'</td><td class="state">'+pill(row.status)+receiptSummary(row)+'</td></tr>';
  }).join("");
  return '<table class="activities"><caption class="sr">最近学习活动</caption><thead><tr><th scope="col">发起时间</th><th scope="col">学生</th><th scope="col">动作</th><th scope="col">结果</th></tr></thead><tbody>'+rows+'</tbody></table>'+
    (listing.nextCursor?'<p class="pager"><a href="'+urlFor(url,{cursor:listing.nextCursor})+'">查看更早活动 →</a></p>':'');
}
function auditLog(audit,url) {
  if (!audit) return "";
  const next=audit.nextCursor;
  return '<details id="audit" class="box supplemental"'+(url.searchParams.has("auditCursor")?' open':'')+'><summary>访问审计</summary>'+
    ((audit.items || []).length?'<ol class="audit">'+audit.items.map(row=>
      '<li><span>'+time(row.at)+'</span><span>'+escape(({detail:"查看了详情",image:"查看了原图"})[row.action] || "访问记录")+
      '</span><small>访问者 <code>'+escape(row.actor)+'</code></small><small>活动 <code>'+escape(row.ref)+'</code></small></li>').join("")+'</ol>':'<p class="muted">尚无详情或原图访问记录。</p>')+
    (next?'<p class="pager"><a href="'+urlFor(url,{auditCursor:next},[...filters,"cursor"])+'#audit">更早的访问记录 →</a></p>':'')+'</details>';
}
function entry(label,value) {
  return '<div><dt>'+label+'</dt><dd>'+value+'</dd></div>';
}
function timeline(detail) {
  const operation=detail.operation;
  if (detail.batchExperience) {
    const x=detail.batchExperience,goal=x.goal==="first"?"作业首题或最终报告":"考卷整份报告";
    const ms=n=>Number.isFinite(n)?elapsed(n):"未记录";
    return '<section class="box"><h2>学生等待体验</h2><dl class="facts">'+[
      entry("计时目标",goal),entry("提交至页图上传完毕",ms(x.uploadMs)),
      entry("受理至服务端可交付",ms(x.available==null?null:x.available-x.started)),
      entry("浏览器首次可见",x.seen!=null?time(x.seen):"尚无显示回执"),
      entry("提交至屏幕显示",ms(x.clientMs)),
      entry("观看方式",x.mode==="continuous"?"留在前台":x.mode==="returned"?"返回或其他设备查看":"未知")
    ].join("")+'</dl></section>';
  }
  if (!operation) return '';
  const start=operation.acceptedAt;
  const end=operation.completedAt;
  const values=[
    entry("已受理",time(start)),entry("首次输出",time(operation.firstOutputAt)),
    entry("处理完成",time(end)),entry("浏览器接收",operation.answerVisible?'已显示回答':'显示情况未知')
  ];
  if (Number.isFinite(start) && Number.isFinite(end) && end>=start) values.push(entry("处理用时",elapsed(end-start)));
  if (Number.isInteger(operation.retries)) values.push(entry("后台重试",operation.retries+' 次'+(operation.recovered?'，已恢复':'')));
  values.push(entry("前台错误",operation.errorVisible?'曾显示错误':'未收到错误回执'));
  values.push(entry("学生手动重试",operation.manualRetry?'已点击':'未收到点击回执'));
  return '<section class="box"><h2>处理与回执</h2><dl class="facts">'+values.join("")+'</dl></section>';
}
function attemptTimeline(detail) {
  const rows=detail.attempts;
  if (!rows?.length) return "";
  const duration=(from,to)=>Number.isFinite(from) && Number.isFinite(to) && to>=from ? elapsed(to-from) : "";
  const first=rows[0];
  const wait=duration(detail.acceptedAt,first.startedAt);
  const stages={review:"批改",confirm:"确认",correct:"订正",recheck:"复核原作答",solve:"解题",followup:"追问",practice:"出题",
    assessment:"批改练习",independent_review:"复核",legacy:"练习解答"};
  const items=rows.map((row,index)=>{
    const facts=[
      ["开始执行",time(row.startedAt)],["处理题图",Number.isInteger(row.pages)?row.pages+" 张":""],
      ["准备请求",duration(row.startedAt,row.requestAt)],["发起请求至收到响应头",duration(row.requestAt,row.headersAt)],
      ["响应头至首段模型正文",duration(row.headersAt,row.firstTextAt)],
      ["发起请求至首个可展示内容",duration(row.requestAt,row.visibleAt)],
      ["接收完整输出",duration(row.headersAt,row.receivedAt)],["返回后的校验与处理",duration(row.receivedAt,row.finishedAt)],
      ["上游 HTTP",Number.isInteger(row.status)?String(row.status):""],
      ["供应商请求编号",escape(row.requestId || "")],["Ray ID",escape(row.rayId || "")],
      ["失败原因",escape(reasons[row.category] || row.category || "")],["校验详情",validationLabels.get(row.validation) || ""],["上游错误码",escape(row.code || "")]
    ];
    const outcome=row.outcome==="success"?"完成":row.outcome==="failure"?"失败":"尚无终态";
    return '<li><strong>第 '+(index+1)+' 次调用 · '+escape(stages[row.stage] || "处理")+
      (row.group?' · 第 '+escape(row.group)+' 组':'')+' · '+outcome+'</strong><dl class="facts">'+
      facts.filter(([,value])=>value!=="").map(([label,value])=>entry(label,value)).join("")+'</dl></li>';
  });
  return '<section class="box"><h2>分段耗时</h2>'+(wait?'<p>受理至首次执行 · '+wait+'</p>':'')+
    '<ol>'+items.join("")+'</ol><p class="muted">并行调用的用时有重叠。首个可展示内容从请求发起计时。</p></section>';
}
function textBlock(label,text) {
  if (!text) return "";
  return '<div class="content-block"><h3>'+label+'</h3><div class="body-text">'+escape(text)+'</div></div>';
}
function transcript(detail) {
  const parts=[];
  if (detail.question) parts.push(textBlock(detail.batch?"名称":"原题",detail.question));
  if (detail.recognizedQuestion && detail.recognizedQuestion!==detail.question) parts.push(textBlock("题面转录",detail.recognizedQuestion));
  if (detail.batch) {
    const batch=detail.batch;
    parts.push('<p class="muted">'+(batch.kind==="exam"?"考卷":"作业")+' · '+escape(batch.pages)+' 页</p>');
    for (const item of batch.items || []) {
      parts.push('<div class="batch-item"><h3>'+escape(item.number || '题目')+'</h3>'+textBlock("题面",item.question)+textBlock("学生作答",item.studentAnswer)+textBlock("批改反馈",item.answer)+'</div>');
    }
  }
  const history=detail.history || [];
  if (history.length) {
    for (const turn of history) {
      if (!turn.message && !turn.answer) continue;
      parts.push('<div class="turn"><h3>'+escape(actions[turn.action] || "对话")+'</h3>'+
        textBlock("学生",turn.message)+textBlock("会会",turn.answer)+'</div>');
    }
  } else {
    parts.push(textBlock("学生",detail.message),textBlock("会会",detail.answer));
  }
  const pictures = (detail.pictures || []).filter(p=>p?.id);
  if (pictures.length) {
    parts.push('<div class="content-block"><h3>原图</h3><ul class="image-links">'+pictures.map((p,i)=>{
      const params=new URLSearchParams({ref:detail.ref,id:p.id});
      return '<li><a href="'+base+'/image?'+escape(params)+'" target="_blank" rel="noopener noreferrer">查看第 '+(i+1)+' 张原图 <span class="sr">（新窗口）</span></a></li>';
    }).join("")+'</ul></div>');
  }
  if (!parts.some(Boolean)) {
    if (!learningActions.has(detail.action) && !["batch_exam","batch_homework"].includes(detail.action) && !detail.batch) return "";
    parts.push('<p class="muted">'+(detail.available===false?'原始内容已不可用。':'尚无可展示的题面或回答。')+'</p>');
  }
  return '<section class="box"><h2>学习内容</h2>'+parts.join("")+'</section>';
}
function detailView(detail,url) {
  const back='<p class="back"><a href="'+urlFor(url,{},[...filters,"cursor"])+'">← 返回活动列表</a></p>';
  if (!detail) return back+'<section class="box"><h1>活动详情不可用</h1><p class="muted">该记录不存在或已过保留期。</p></section>';
  const title=actions[detail.action] || "活动详情";
  const summary=[entry("学生",escape(detail.accountName || '未知学生')),entry("结果",pill(detail.status)),entry("最近更新",time(detail.at))];
  if (tags(detail)) summary.push(entry("课程标签",tags(detail)));
  if (detail.value==='familiar' || detail.value==='unfamiliar') summary.push(entry("掌握状态",detail.value==='familiar'?'已熟悉':'还不会'));
  if (detail.reason) summary.push(entry("原因",escape(reasons[detail.reason] || detail.reason)));
  return back+'<section class="box"><h1>'+escape(title)+'</h1><dl class="facts">'+summary.join("")+'</dl></section>'+
    timeline(detail)+attemptTimeline(detail)+transcript(detail);
}
function notifications(delivery) {
  if (!delivery) return '<section class="box"><h2>Slack 通知</h2><p class="muted">暂时无法读取投递状态。</p></section>';
  const count = n => Number.isSafeInteger(n) && n>=0 ? n+' 条' : '未知';
  const summary = !delivery.configured?'未配置':delivery.failed?'有失败投递':delivery.pending?'有待投递通知':'已配置';
  const values=[
    entry("最近送达",time(delivery.lastDeliveredAt)),entry("待投递",count(delivery.pending)),
    entry("其中正在重试",count(delivery.retrying)),entry("投递失败",count(delivery.failed)),
    entry("最近一次尝试",time(delivery.lastAttemptAt)),entry("上次检查",time(delivery.lastTickAt))
  ];
  if (delivery.pending && Number.isFinite(delivery.oldestPendingMs)) values.push(entry("最长等待",elapsed(delivery.oldestPendingMs)));
  if (delivery.lastError) {
    const descriptions = {
      rate_limit:"Slack 暂时限制发送频率", webhook_unavailable:"频道通知地址不可用",
      upstream:"Slack 服务暂时不可用", connection:"连接 Slack 失败",
      payload_rejected:"Slack 拒绝了通知内容", redirect_rejected:"通知地址发生重定向，已停止转发"
    };
    values.push(entry("最近错误",Object.hasOwn(descriptions,delivery.lastError)?descriptions[delivery.lastError]:"投递异常"));
  }
  return '<details class="box supplemental"><summary>Slack 通知 <small>'+summary+'</small></summary><dl class="facts">'+values.join("")+'</dl></details>';
}
const css = `
:root{color-scheme:light;--bg:#faf9f5;--paper:#fffefa;--ink:#22211f;--muted:#696660;--line:#dedbd4;--soft:#f1efe8;--accent:#99472f;--sans:"Huihui Sans","Source Han Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 var(--sans);overflow-wrap:anywhere}
a{color:var(--accent);text-underline-offset:3px}a:hover{text-decoration:underline}button,input,select{font:inherit}a:focus-visible,summary:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}header{border-bottom:1px solid var(--line)}.wrap{width:min(100% - 40px,1024px);margin-inline:auto}.bar{min-height:57px;display:flex;align-items:center;gap:10px}.brand{font-size:20px;font-weight:620;letter-spacing:-.04em}.brand b{color:var(--accent);font:700 32px/.7 Georgia,serif;vertical-align:-.13em}.context{font-size:13px;border-left:1px solid var(--line);padding-left:10px;color:var(--muted)}
main{padding-block:32px 64px}h1,h2,h3,p,dl{margin:0}h1{font-size:clamp(26px,4vw,36px);font-weight:580;letter-spacing:-.04em;line-height:1.3}h2{font-weight:590;font-size:20px}h3{font-weight:560;font-size:15px}
.lead{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:22px}.lead small,.muted,small{color:var(--muted)}.box{padding:20px 24px;border:1px solid var(--line);background:var(--paper);border-radius:12px;margin:14px 0}
.overview dl{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.overview dd{margin:3px 0 0;font-weight:550;font-size:clamp(17px,2.2vw,23px);font-variant-numeric:tabular-nums}.overview dt,.overview p{font-size:13px}.overview p{margin-top:8px}.box summary{cursor:pointer;min-height:28px}.daily-summary{padding-top:6px;color:var(--muted);font-size:14px}.activities tr:target{background:var(--soft);scroll-margin-top:24px}
.filters{display:grid;grid-template-columns:1.3fr repeat(3,1fr) auto;gap:12px;align-items:end;margin-bottom:20px}
.filters label{font-weight:520;font-size:13px}.filters select,.filters input{display:block;width:100%;min-width:0;max-width:100%;height:42px;margin-top:5px;padding:0 9px;border:1px solid var(--line);border-radius:6px;color:var(--ink);background:var(--paper)}
.filters button{color:white;background:var(--accent);padding:0 18px;min-height:42px;border:0;border-radius:6px;font-weight:540;cursor:pointer}.filter-actions{display:flex;align-items:center;gap:12px;min-height:42px}.activities{width:100%;border-spacing:0;text-align:left;font-size:14px;table-layout:fixed}.activities th{font-weight:500;font-size:12px;color:var(--muted);background:var(--soft)}.activities th,.activities td{padding:11px 12px;border-bottom:1px solid var(--line);vertical-align:middle}.activities th:nth-child(1){width:26%}.activities th:nth-child(2){width:16%}.activities th:last-child{width:18%}.activities .what a{display:inline-block;padding:3px 0;color:var(--ink);font-weight:580}.activities small{display:block}.state small{font-size:12px;margin-top:3px}.activities .when,time{font-variant-numeric:tabular-nums}.activities .when{color:var(--muted);font-size:13px}
.pill{display:inline-flex;gap:7px;align-items:center;padding:2px 8px;border-radius:100px;font-size:12px;white-space:nowrap;background:var(--soft);color:var(--muted)}.pill:before{content:"";background:currentColor;width:5px;height:5px;border-radius:50%}.pill.success{color:#365943;background:#e9eee7}.pill.failed{color:#923d2b;background:#f6e9e5}.pill.pending{color:#765428;background:#f4ead8}
.empty{padding:24px 0;color:var(--muted);border-top:1px solid var(--line)}.pager{margin-top:16px}.back{margin-bottom:14px;font-size:14px}.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:16px 22px;margin-top:16px}.facts dt,.content-block>h3{font-size:13px;color:var(--muted);font-weight:500}.facts dd{margin:3px 0 0;font-weight:520}.content-block{margin-top:15px}.body-text{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.8}.turn,.batch-item{border-top:1px solid var(--line);padding-top:16px;margin-top:18px}.turn .content-block,.batch-item .content-block{margin-top:7px}
.image-links{padding-left:1.25rem;line-height:2}.supplemental summary{cursor:pointer;font-weight:570}.supplemental summary small{font-weight:400;margin-left:8px}.audit{padding:0;list-style:none;margin:14px 0 0}.audit li{padding:12px 0;border-top:1px solid var(--line);display:grid;grid-template-columns:1fr 1fr;gap:2px 16px}.audit li>span:first-child{font-size:13px;color:var(--muted)}.audit code{font:inherit;font-variant-numeric:tabular-nums}
@media(max-width:740px){.wrap{width:calc(100% - 28px)}main{padding-top:22px}.box{padding:16px}.filters{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.filter-actions{grid-column:1/-1}.filters input,.filters select{font-size:16px}.facts{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:560px){.activities,.activities tbody{display:block}.activities thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.activities tr{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"what state" "who when";gap:4px 12px;border-top:1px solid var(--line);padding:12px 0}.activities td{border:0;padding:0}.what{grid-area:what}.who{grid-area:who;color:var(--muted);font-size:13px}.when{grid-area:when;text-align:end}.state{grid-area:state;text-align:end}.audit li{display:flex;flex-direction:column}.lead{align-items:end}.lead small{font-size:12px}}
`;
function dailyReport(daily, accounts) {
  if (!daily) return "";
  const names = new Map(accounts.map(account => [account.accountRef,account.accountName]));
  const rows = daily.accounts.map(account => {
    const title = escape(names.get(account.accountRef) || "未知账号");
    const count = key => account.counts[key] || 0;
    return "<li><strong>"+title+"</strong> · 登录 "+count("login")+" 次 · 提问 "+count("solve")+" 次 · 追问 "+
      count("followup")+" 次 · 复习 "+account.reviewCount+" 题 · 标为熟悉 "+account.mastery.familiar+" 次</li>";
  }).join("");
  const goals=(daily.reviewGoals || []).map(row=>{
    const goal=row.goal==="first"?"作业首题（1 分钟）":"考卷整份（5 分钟）";
    return '<li>'+goal+' · '+row.runs+' 份，达到慢任务阈值 '+row.slow+' 份。收到显示回执 '+row.shown+' 份，其中全程前台 '+row.continuous+' 份。</li>';
  }).join("");
  const metric = value=>Number.isInteger(value)?value+" 条":"未知";
  return '<section class="box"><details><summary>'+escape(daily.day)+' 当日使用简报 · 活跃 '+daily.activeAccounts+' 个账号</summary>'+
    (rows?"<ul>"+rows+"</ul>":"<p>当天没有已观测到的账号活动。</p>")+
    (goals?"<h3>批改等待</h3><ul>"+goals+"</ul>":"")+'</details>'+
    '<p class="daily-summary">失败 '+metric(daily.statuses?.failed)+' · 重试后恢复 '+metric(daily.recovered)+' · 等待过长 '+metric(daily.longWait)+'</p>'+
    (daily.truncated?"<small>此日仅覆盖部分时段。</small>":"")+"</section>";
}

export function activityPage({listing={items:[]},accounts=[],delivery,audit,detail,daily}, url) {
  const isDetail=url.searchParams.has("ref");
  const now=Date.now(),today=new Date(now+8*3600000).toISOString().slice(0,10);
  const page=isDetail ? detailView(detail,url) :
    '<div class="lead"><h1>使用动态</h1><small><a href="'+urlFor(url,{day:today},[])+'">今日简报</a> · 北京时间</small></div>'+
    dailyReport(daily,accounts)+activityOverview(listing,url,now)+
    '<section class="box" aria-label="活动列表">'+filterForm(accounts,url)+itemList(listing,url)+'</section>'+
    notifications(delivery)+auditLog(audit,url);
  const headers=publicHeaders();
  headers.set("Content-Type","text/html; charset=utf-8");
  headers.set("Cache-Control","private, no-store");
  headers.set("X-Robots-Tag","noindex, nofollow, noarchive");
  headers.set("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  const html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+(isDetail?'活动详情':'使用动态')+' · 会会管理</title><style>'+css+'</style></head>'+
    '<body><header><div class="wrap bar"><span class="brand"><b aria-hidden="true">“</b> 会会</span><span class="context">管理工作台</span></div></header><main class="wrap">'+page+'</main></body></html>';
  return new Response(html,{status:isDetail && !detail?404:200,headers});
}
