import {validationLabels} from "./model-diagnostics.js";
import {safeActivityLabels, slowThresholdMs} from "./activity-store.js";

const SECOND = 1000, MINUTE = 60 * SECOND, DAY = 24 * 60 * MINUTE;
const RETENTION = 30 * DAY;
const PAUSE_REMINDER = 10 * MINUTE;
const batchSteps = new Map(Object.entries({review:"整份核对",confirm:"确认作答",correct:"检查订正",recheck:"单题复核"}));
const actionNames = new Map(Object.entries({
  solve:"提问", followup:"追问", practice_generated:"生成同类题", practice_submitted:"批改练习",
  solution_viewed:"查看解答", batch_exam:"整理考卷", batch_homework:"批改作业",
  login:"登录", active:"活跃", mastery:"更新掌握状态", review:"复习", rate_limit:"访问限流",
}));
const immediate = new Set(["solve","followup","practice_generated","practice_submitted","solution_viewed","batch_exam","batch_homework"]);
const incidentNames = {errorVisible:"学生看到错误",manualRetry:"学生手动重试",slow:"等待超时",first:"作业首题等待超过 1 分钟",report:"考卷整份等待超过 5 分钟",region:"模型服务地区限制",rate:"触发限流"};
const reasons = new Map(Object.entries({
  authentication:"模型凭据",access_denied:"模型权限",region_restricted:"模型服务地区限制，需管理员核查",not_configured:"缺少配置",quota:"额度",rate_limit:"限流",
  rate_or_quota:"流量或额度限制",invalid_output:"模型结果无效",timeout:"模型超时",upstream_http:"上游服务",
  connection:"上游连接",request_rejected:"请求被拒绝",refusal:"模型拒答",duplicate_practice:"练习重复",
  internal:"内部错误",worker_restart:"任务恢复",queue_full:"队列已满",
}));
const criticalCauses = ["authentication", "access_denied", "not_configured", "quota"];
const queues = {
  learning:{label:"解题与练习", count:6, wait:2*MINUTE},
  batches:{label:"作业与考卷", count:4, wait:5*MINUTE},
  delivery:{label:"通知投递", count:32, wait:5*MINUTE},
};
const validRef = value => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const integer = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const dayString = ms => new Date(ms).toISOString().slice(0,10);
const nextDay = day => dayString(Date.parse(day+"T00:00:00Z")+DAY);
const actor = account => validRef(account) ? "账号 "+account.slice(0,8) : "匿名访问";
const duration = ms => ms<SECOND ? ms+" 毫秒" : Math.round(ms/100)/10+" 秒";
const clockText = ms => ms > 0 && Number.isSafeInteger(ms) ? new Date(ms+8*60*MINUTE).toISOString().slice(11,16) : "—";

// Never let request headers choose the links sent to a third party.
function activityLink(host) {
  if (typeof host !== "string" || host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return null;
  return "https://" + host + "/ops/activity";
}

function webhookURL(value) {
  // Only accept the credential issued by Slack. Never follow redirects or accept a caller-selected destination.
  if (typeof value !== "string" || !/^https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9_-]+$/.test(value)) return null;
  return value;
}

async function acknowledged(response) {
  const reader=response.body?.getReader();
  if (!reader) return false;
  const decoder=new TextDecoder();
  let total=0, text="";
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) return text.trim()==="ok";
      total+=value.byteLength;
      if (total>16) return false;
      text+=decoder.decode(value);
    }
  } finally {
    void reader.cancel().catch(()=>{});
  }
}

function operationTiming(event,operation,timing) {
  // One ref can have failed and then been retried successfully before cron runs.
  // Never attribute a newer attempt's timings or browser acknowledgement to the earlier failure.
  const op=Number.isSafeInteger(operation?.completedAt) && operation.completedAt<=event.at ? operation : null;
  const first=op?.firstOutputAt;
  // A non-streaming/cache hit can fill first_output with the completion timestamp.
  const sampled=Number.isSafeInteger(timing?.firstMs) && first<op?.completedAt;
  const timings=[sampled ? "首段处理 "+duration(timing.firstMs) : "首段耗时未知",
    Number.isSafeInteger(op?.retries) ? "累计自动重试 "+integer(op.retries)+" 次" : "自动重试次数未知"];
  if (op?.recovered===1 || op?.recovered===true) timings.push("后台已恢复");
  timings.push(op?.answerVisible===1 || op?.answerVisible===true ? "浏览器已显示" : "浏览器显示未知");
  return timings.join(" · ");
}

function summary(event,operation,timing,base) {
  const labels = safeActivityLabels(event);
  const heading=[actor(event.accountRef),actionNames.get(event.action),event.status === "failed" ? "失败" : "完成",
    labels.subject, ...labels.topics, timing ? (timing.partial?"已记录处理 ":"本轮实际处理 ")+duration(timing.ms) : "",
    timing?.ms>=slowThresholdMs(event.action) ? "处理较久" : "",
    reasons.get(event.reason)].filter(Boolean).join(" · ");
  const detail=["batch_exam","batch_homework"].includes(event.action) ? batchCounts(event.batchCounts) : operationTiming(event,operation,timing);
  return [heading,detail,base+"?ref="+event.ref].filter(Boolean).join("\n");
}

function batchCounts(counts) {
  if (!counts) return "";
  const fields={materials:"份材料",actions:"次处理",pages:"页",items:"题",correct:"题正确",wrong:"题错误",uncertain:"题待核",
    suggestion:"条建议",dismissed:"条已忽略",corrected:"条已修正",confirmed:"条已确认"};
  return Object.entries(fields).filter(([key])=>integer(counts[key])>0).map(([key,name])=>counts[key]+name).join(" · ");
}

function pauseNotice(event, current, now, escalated, base) {
  const continuing=current.status==="pending";
  let stage="处理暂停，已停止自动重试";
  if (continuing) {
    stage=current.value==="processing" ? "后台正在继续核对" : "后台已重新排队";
    if (current.value==="queued" && integer(current.due)>now && current.due<=now+DAY)
      stage="后台已排队，预计 "+clockText(current.due)+" 重试";
  }
  const reason=current.reason || event.reason;
  const guidance=continuing ? "无需重复提交，请跟踪处理进度。" :
    reason==="invalid_output" ? "请检查结果校验记录，避免重复提交同一份材料。" :
    reason==="region_restricted" || criticalCauses.includes(reason) ? "请先核查模型服务权限和额度。" :
    "请查看失败记录，确认原因后再继续处理。";
  return [escalated ? "会会告警 · 暂停后 10 分钟仍未完成" : "会会告警 · "+(continuing ? "曾暂停" : "需要处理"),
    [actor(event.accountRef),actionNames.get(event.action),batchSteps.get(current.step),stage].filter(Boolean).join(" · "),
    (current.validation || reasons.get(reason) || "原因待核查")+"。"+guidance,base+"?ref="+event.ref].join("\n");
}

function learningDetails(scope) {
  const details=[];
  const {familiar,unfamiliar}=scope.mastery || {};
  if (integer(familiar) || integer(unfamiliar)) details.push("掌握标记 · 已熟悉 "+integer(familiar)+"、还不会 "+integer(unfamiliar));
  if (integer(scope.reviewCount)) details.push("复习 "+integer(scope.reviewCount)+" 次");
  for (const [key,label] of [["exam","考卷"],["homework","作业"]]) {
    const text=batchCounts(scope.batches?.[key]);
    if (text) details.push(label+" "+text);
  }
  return details;
}

function renderDaily(day, data, state, deliveries, base) {
  const counts = Object.keys(data.counts || {}).filter(key=>actionNames.has(key) && integer(data.counts[key]));
  const lines = ["会会使用日报 · "+day, "活跃账号 "+integer(data.activeAccounts)+" · 活动 "+integer(data.total),
    counts.map(key=>actionNames.get(key)+" "+integer(data.counts[key])).join(" · "),
    "完成 "+integer(data.statuses?.success)+" · 失败 "+integer(data.statuses?.failed)+" · 进行中 "+integer(data.statuses?.pending),
    "长等待 "+integer(data.longWait)+" · 后台重试 "+integer(data.retries)+" · 手动重试 "+integer(data.manualRetry)+
    " · 学生看到错误 "+integer(data.errorVisible)+" · 恢复 "+integer(data.recovered),...learningDetails(data)];
  for (const a of (data.accounts || [])) {
    if (!validRef(a.accountRef)) continue;
    const usage = counts.filter(key=>integer(a.counts?.[key])).map(key=>actionNames.get(key)+" "+integer(a.counts[key]));
    const topics=safeActivityLabels({topics:Object.keys(a.topics || {}).sort((x,y)=>integer(a.topics[y])-integer(a.topics[x]))}).topics.slice(0,2);
    lines.push(actor(a.accountRef)+" · "+(usage.join("、") || "无记录")+
      (a.firstLoginAt ? " · 首末登录 "+clockText(a.firstLoginAt)+"–"+clockText(a.lastLoginAt) : "")+
      " · 首末活跃 "+clockText(a.firstActiveAt)+"–"+clockText(a.lastActiveAt)+
      (topics.length ? " · "+topics.join("、") : ""),...learningDetails(a).map(text=>"  "+text));
  }
  if (data.truncated) lines.push("本日记录覆盖不完整");
  lines.push("当日送达 "+deliveries.sent+" · 当日终止 "+deliveries.failed,
    "投递快照 · 待发 "+state.pending+" · 重试中 "+state.retrying+" · 终止 "+state.failed+
    " · 最近送达 "+clockText(state.lastDeliveredAt), base+"?day="+day);
  const pages=[];
  let page="";
  for (const line of lines.filter(Boolean)) {
    if (page.length+line.length>3200) {pages.push(page);page="会会使用日报（续） · "+day;}
    page+=(page?"\n":"")+line;
  }
  pages.push(page);
  return pages;
}

const initialized = new WeakSet();
export class ActivityDelivery {
  constructor(store, activity, env, {now=Date.now, send=(url,opts)=>fetch(url,opts), sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}) {
    this.store=store;
    this.activity=activity;
    this.base = activityLink(env.PUBLIC_HOST);
    this.url = this.base && webhookURL(env.HUIHUI_ACTIVITY_SLACK_WEBHOOK);
    this.now=now;
    this.send=send;
    this.sleep=sleep;
    this.sql=store.sql;
    if (initialized.has(store)) return;
    store.storage.transactionSync(()=>{
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_slack_state(id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0,
        signal_cursor INTEGER NOT NULL DEFAULT 0, report_day TEXT, next_send INTEGER NOT NULL DEFAULT 0,
        last_tick INTEGER, last_attempt INTEGER, last_delivered INTEGER, last_error TEXT, cleaned INTEGER NOT NULL DEFAULT 0)`);
      this.sql.exec("INSERT OR IGNORE INTO activity_slack_state(id) VALUES(1)");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_slack_queue(id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        created INTEGER NOT NULL, due INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', tries INTEGER NOT NULL DEFAULT 0,
        lease TEXT, finished INTEGER)`);
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_slack_due ON activity_slack_queue(state,due,id)");
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_slack_priority ON activity_slack_queue(id) WHERE state='pending' AND token GLOB 'ops/*'");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS activity_slack_issues(ref TEXT NOT NULL,kind TEXT NOT NULL,group_id TEXT NOT NULL,
        started INTEGER NOT NULL,resolved INTEGER,PRIMARY KEY(ref,kind))`);
      this.sql.exec("CREATE INDEX IF NOT EXISTS activity_slack_open ON activity_slack_issues(group_id,resolved)");
    });
    initialized.add(store);
  }

  status() {
    const info = this.store.one("SELECT * FROM activity_slack_state WHERE id=1");
    const counts = this.store.one(`SELECT COUNT(*) FILTER(WHERE state='pending') AS pending,
      COUNT(*) FILTER(WHERE state='pending' AND tries>0) AS retrying,COUNT(*) FILTER(WHERE state='failed') AS failed,
      MIN(created) FILTER(WHERE state='pending') AS oldest FROM activity_slack_queue`);
    return {configured:Boolean(this.url),pending:counts.pending,retrying:counts.retrying,failed:counts.failed,
      oldestPendingMs:counts.oldest===null?null:Math.max(0,this.now()-counts.oldest),lastDeliveredAt:info.last_delivered,
      lastAttemptAt:info.last_attempt,lastError:info.last_error,lastTickAt:info.last_tick};
  }

  enqueue(token, body, now) {
    this.sql.exec("INSERT OR IGNORE INTO activity_slack_queue(token,body,created,due) VALUES(?,?,?,?)",token,body,now,now);
  }

  incident(event,kind,now) {
    const group=[event.accountRef || "anonymous",event.action,kind].join("/");
    if (this.store.one("SELECT 1 FROM activity_slack_issues WHERE ref=? AND kind=?",event.ref,kind)) return;
    // Anonymous login attempts have no reliable recovery identity. Re-arm only after a quiet 24h.
    if (!event.accountRef && event.action==="rate_limit") this.sql.exec(`UPDATE activity_slack_issues SET resolved=?
      WHERE group_id=? AND resolved IS NULL AND NOT EXISTS(SELECT 1 FROM activity_slack_issues
      WHERE group_id=? AND resolved IS NULL AND started>?)`,now,group,group,event.at-DAY);
    const open=this.store.one("SELECT 1 FROM activity_slack_issues WHERE group_id=? AND resolved IS NULL LIMIT 1",group);
    this.sql.exec("INSERT INTO activity_slack_issues(ref,kind,group_id,started) VALUES(?,?,?,?)",event.ref,kind,group,event.at);
    if (!open) this.enqueue("alert/"+kind+"/"+event.ref,["会会提醒",incidentNames[kind],actor(event.accountRef),actionNames.get(event.action)]
      .join(" · ")+"\n"+this.base+"?ref="+event.ref,now);
  }

  resolve(event,kind,now) {
    const group=[event.accountRef || "anonymous",event.action,kind].join("/");
    const resolved=this.sql.exec("UPDATE activity_slack_issues SET resolved=? WHERE ref=? AND kind=? AND resolved IS NULL RETURNING ref",
      now,event.ref,kind).toArray();
    if (resolved.length && !this.store.one("SELECT 1 FROM activity_slack_issues WHERE group_id=? AND resolved IS NULL LIMIT 1",group)) {
      const outcome=event.status==="failed" ? "等待已结束，操作失败" : "会会恢复";
      this.enqueue("resolved/"+kind+"/"+event.ref,outcome+" · "+incidentNames[kind]+" · "+actor(event.accountRef)+" · "+
        actionNames.get(event.action)+"\n"+this.base+"?ref="+event.ref,now);
    }
  }

  describe(event) {
    const op=event.action.startsWith("batch_") ? null : this.activity.operation(event.ref);
    return summary(event,op,this.activity.processingTime?.(event,op?.firstOutputAt),this.base);
  }

  validation(ref) {
    const last=this.store.one(`SELECT json_extract(body,'$.validation') AS detail FROM activity_attempt_timing
      WHERE ref=? AND CASE WHEN json_valid(body) THEN json_extract(body,'$.category') END='invalid_output'
      ORDER BY started DESC LIMIT 1`,ref);
    return validationLabels.get(last?.detail);
  }

  // Only called after the job has committed its retry or failure. No exception
  // text, student input, or model response is allowed in the notification.
  registerError(ref,reason) {
    if (!validRef(ref)) return;
    const now=this.now();
    return this.store.storage.transactionSync(()=>{
      const event=this.activity.latestEvent(ref);
      if (!event || event.status==="success" || !immediate.has(event.action) || (event.accountRef && !validRef(event.accountRef))) return;
      if (event.status==="failed") {
        if (event.action.startsWith("batch_")) return this.batchPause(event,now);
        this.turn(event,now);
        return;
      }
      const label=reason==="invalid_output" && this.validation(ref);
      this.enqueue("ops/retrying/"+ref+"/"+event.seq,["会会告警 · 后台仍在处理",
        [actor(event.accountRef),actionNames.get(event.action),label || reasons.get(reason) || "原因待核查"].join(" · "),
        "无需重复提交。若处理停止，将再次告警。",this.base+"?ref="+ref].join("\n"),now);
    });
  }

  turn(event,now) {
    const failed=event.status==="failed";
    const retry=this.store.one("SELECT 1 FROM activity_slack_queue WHERE token GLOB ? LIMIT 1","ops/retrying/"+event.ref+"/*");
    const heading=failed ? "会会告警 · 需要处理\n" : retry ? "会会恢复 · 任务已完成\n" : "";
    const token=failed ? "ops/failed/"+event.ref+"/"+event.seq : "turn/"+event.seq+"/"+event.ref;
    this.enqueue(token,heading+this.describe(event),now);
  }

  batchPause(event,now,escalated=false) {
    // Terminal transitions are durable. Check the latest state in case a retry already ran before cron.
    const current=this.store.one(`SELECT e.status,e.value,e.reason,e.at,json_extract(b.body,'$._job.action') AS step,
      json_extract(b.body,'$._job.queuedAt') AS queuedAt,
      x.started,json_extract(b.body,'$._job.startedAt') AS activeStart,json_extract(b.body,'$.status') AS batchStatus,
      CASE WHEN e.value='queued' THEN json_extract(b.body,'$._job.due') END AS due
      FROM activity_events e JOIN activity_sources s USING(ref)
      LEFT JOIN activity_batch_experience x USING(ref)
      LEFT JOIN study_batches b ON b.uid=s.uid AND b.id=s.bid WHERE e.ref=?`,event.ref);
    if (!current || current.status==="success") return;
    if (!escalated && current.status==="failed" && current.at!==event.at) return;
    // Appending pages starts a different review on the same material.
    if (current.batchStatus==="ready" || (current.started && current.activeStart && current.started!==current.activeStart)) {
      if (escalated) {
        this.sql.exec("UPDATE activity_slack_issues SET resolved=? WHERE ref=? AND kind='batchPause' AND resolved IS NULL",now,event.ref);
        this.sql.exec("DELETE FROM activity_slack_queue WHERE state='pending' AND lease IS NULL AND token=?","ops/paused/"+event.ref);
      }
      return;
    }
    let token=(escalated?"ops/reminder/":"ops/paused/")+event.ref;
    if (!escalated) {
      const opened=this.sql.exec(`INSERT OR IGNORE INTO activity_slack_issues(ref,kind,group_id,started)
        VALUES(?,'batchPause','batchPause',?) RETURNING ref`,event.ref,event.at).toArray();
      if (!opened.length) {
        // A deliberate resume starts another run. Keep a single ten-minute
        // escalation for this incident, but notify if the new run stops too.
        const issue=this.store.one("SELECT started FROM activity_slack_issues WHERE ref=? AND kind='batchPause'",event.ref);
        if (current.status!=="failed" || current.at!==event.at || !(current.queuedAt>issue.started)) return;
        token="ops/failed/"+event.ref+"/"+event.seq;
      }
      // A pause supersedes the wait. Avoid a second "wait ended" notification or a stale queued warning.
      this.sql.exec("UPDATE activity_slack_issues SET resolved=? WHERE ref=? AND kind<>'batchPause' AND resolved IS NULL",now,event.ref);
      this.sql.exec("DELETE FROM activity_slack_queue WHERE state='pending' AND lease IS NULL AND token IN (?,?,?)",
        "alert/first/"+event.ref,"alert/report/"+event.ref,"alert/slow/"+event.ref);
    } else {
      // Replace an unsent first notice after an outage. Never remove a leased delivery.
      this.sql.exec("DELETE FROM activity_slack_queue WHERE state='pending' AND lease IS NULL AND token=?","ops/paused/"+event.ref);
    }
    if ((current.reason || event.reason)==="invalid_output") current.validation=this.validation(event.ref);
    this.enqueue(token,pauseNotice(event,current,now,escalated,this.base),now);
    return true;
  }

  batchRecovered(event,now) {
    const closed=this.sql.exec(`UPDATE activity_slack_issues SET resolved=?
      WHERE ref=? AND kind='batchPause' AND resolved IS NULL RETURNING ref`,now,event.ref).toArray();
    if (!closed.length) return false;
    this.sql.exec("DELETE FROM activity_slack_queue WHERE state='pending' AND lease IS NULL AND token IN (?,?)",
      "ops/paused/"+event.ref,"ops/reminder/"+event.ref);
    this.enqueue("ops/recovered/"+event.ref,"会会恢复 · 暂停的任务已完成\n"+this.describe(event),now);
    return true;
  }

  signal(event,now) {
    if (!validRef(event.ref) || (event.accountRef && !validRef(event.accountRef)) || !actionNames.has(event.action)) return;
    if (event.action.startsWith("batch_") && this.store.one(
      "SELECT 1 FROM activity_slack_issues WHERE ref=? AND kind='batchPause'",event.ref)) return;
    const kinds=[];
    if (event.errorVisible) kinds.push("errorVisible");
    if (event.manualRetry) kinds.push("manualRetry");
    if (["first","report"].includes(event.goal)) {
      if (event.goalMs>=(event.goal==="first"?60000:300000)) kinds.push(event.goal);
    } else if (event.status==="pending" && Math.min(event.durationMs,now-event.at)>=slowThresholdMs(event.action)) kinds.push("slow");
    if (event.reason==="region_restricted") kinds.push("region");
    if (event.rateLimited || event.action==="rate_limit" || ["rate_limit","rate_or_quota"].includes(event.reason)) kinds.push("rate");
    const past=[];
    for (const kind of kinds) {
      if ((event.status==="success" && event.action!=="rate_limit") || (kind===event.goal && event.goalEnded)) {
        if (kind===event.goal) this.resolve(event,kind,now);
        // The first observation can arrive after a fast automatic retry. Never send a stale open alert.
        const inserted=this.sql.exec(`INSERT OR IGNORE INTO activity_slack_issues(ref,kind,group_id,started,resolved)
          VALUES(?,?,?,?,?) RETURNING ref`,event.ref,kind,[event.accountRef,event.action,kind].join("/"),event.at,now).toArray();
        if (inserted.length) past.push(kind);
      } else this.incident(event,kind,now);
    }
    if (past.length) this.enqueue("resolved-before-poll/"+event.ref+"/"+past.join("-"),(event.status==="success"?"操作已完成 · ":event.status==="failed"?"操作失败 · ":"等待已结束 · ")+actor(event.accountRef)+" · "+
      actionNames.get(event.action)+" · 曾出现"+past.map(kind=>incidentNames[kind]).join("、")+"\n"+this.base+"?ref="+event.ref,now);
    if (event.status==="pending" || event.action==="rate_limit") return;
    const open=this.sql.exec("SELECT kind FROM activity_slack_issues WHERE ref=? AND resolved IS NULL",event.ref).toArray();
    for (const {kind} of open) {
      if (event.status==="success" || kind==="slow") this.resolve(event,kind,now);
    }
  }

  checkQueue(key, {count,oldest}, now) {
    const rule = queues[key], name = "queue-incident:"+key;
    const age = oldest > 0 ? Math.max(0,now-oldest) : null;
    const blocked = count>=rule.count || age>=rule.wait;
    const open = this.store.one("SELECT value FROM huihui_store_meta WHERE name=?",name);
    if (Boolean(open)===blocked) return;
    if (blocked) this.sql.exec("INSERT INTO huihui_store_meta(name,value) VALUES(?,?)",name,String(now));
    else this.sql.exec("DELETE FROM huihui_store_meta WHERE name=?",name);
    const state = blocked ? "backlog" : "recovered";
    const detail = ["会会运维",rule.label+(blocked?"积压":"队列已低于告警线"),"等待 "+count+" 项",
      count && age!==null ? "最久 "+duration(age) : ""].filter(Boolean).join(" · ");
    this.enqueue(["ops",key,state,open?.value || now].join("/"),detail+"\n"+this.base,now);
    // A broken webhook cannot be its own only alarm channel. This log contains only bounded fields.
    if (key==="delivery") console.warn({message:"huihui.delivery_queue",state,count,oldestMs:age});
  }

  operations(now) {
    // Reuse the committed, hourly de-duplicated incident claim from OperationMetrics.
    // No student data or exception text is read for a service-wide warning.
    for (const cause of criticalCauses) {
      const stamp = Number(this.store.one("SELECT value FROM huihui_store_meta WHERE name=?","last-operation-alert:"+cause)?.value);
      if (Number.isSafeInteger(stamp) && stamp>now-60*MINUTE && stamp<=now) {
        this.enqueue("ops/model/"+cause+"/"+stamp,"会会运维 · "+reasons.get(cause)+"异常，请核查\n"+this.base,now);
      }
    }
    // Exclude running work and jobs still backing off. Start counting when a retry is eligible.
    if (this.store.one("SELECT 1 FROM sqlite_master WHERE name='learning_jobs'")) {
      this.checkQueue("learning",this.store.one(`SELECT COUNT(*) AS count,
        MIN(MAX(COALESCE(j.accepted_ms,0),COALESCE(a.due,0))) AS oldest
        FROM learning_jobs j LEFT JOIN learning_attempts a USING(uid,rid,eid)
        WHERE j.state='queued' AND COALESCE(a.due,0)<=?`,now),now);
    }
    if (this.store.one("SELECT 1 FROM sqlite_master WHERE name='activity_events'")) {
      // Only revisit recent, explicitly opened pauses. Never page through historical failures at rollout.
      const overdue=this.sql.exec(`SELECT i.ref,e.account_ref AS accountRef,e.action,
        (SELECT d.reason FROM activity_delivery d WHERE d.ref=i.ref AND d.status='failed' ORDER BY d.seq DESC LIMIT 1) AS reason
        FROM activity_slack_issues i JOIN activity_events e USING(ref)
        WHERE i.group_id='batchPause' AND i.resolved IS NULL AND i.started BETWEEN ? AND ?
        AND e.status<>'success' AND NOT EXISTS (SELECT 1 FROM activity_slack_queue WHERE token='ops/reminder/'||i.ref)
        ORDER BY i.started LIMIT 50`,now-DAY,now-PAUSE_REMINDER).toArray();
      for (const event of overdue) this.batchPause(event,now,true);
      // Resolve the indexed pending feed first, avoiding a scan of historical paper bodies.
      this.checkQueue("batches",this.store.one(`SELECT COUNT(*) AS count,
        MIN(MAX(COALESCE(json_extract(b.body,'$._job.queuedAt'),e.accepted),COALESCE(json_extract(b.body,'$._job.due'),0))) AS oldest
        FROM activity_events e JOIN activity_sources s USING(ref)
        JOIN study_batches b ON b.uid=s.uid AND b.id=s.bid JOIN accounts a ON a.id=b.uid AND a.enabled=1
        WHERE e.status='pending' AND e.value='queued' AND e.action IN ('batch_homework','batch_exam')
        AND json_extract(b.body,'$.status')='queued' AND COALESCE(json_extract(b.body,'$._job.due'),0)<=?`,now),now);
    }
    // Excluding these alerts prevents a feedback loop while Slack itself is offline.
    this.checkQueue("delivery",this.store.one(`SELECT COUNT(*) AS count, MIN(created) AS oldest
      FROM activity_slack_queue WHERE state='pending' AND token NOT GLOB 'ops/*'`),now);
  }

  collect(now) {
    const info=this.store.one("SELECT * FROM activity_slack_state WHERE id=1");
    // One bounded page of each feed per invocation. Durable cursors allow bursts to be drained in order.
    const signals=this.activity.incidentSignals(now,{after:info.signal_cursor,limit:100});
    const feed=this.activity.delivery({after:info.cursor,limit:200});
    // Handle pauses before processing wait signals so one failure generates one actionable notice.
    const turns=feed.items.filter(event=>{
      if (!validRef(event.ref) || (event.accountRef && !validRef(event.accountRef))) return false;
      if (!["batch_homework","batch_exam"].includes(event.action)) return true;
      if (event.status==="failed") {
        if (event.at>now-DAY) this.batchPause(event,now);
        return false;
      }
      return event.status!=="success" || !this.batchRecovered(event,now);
    });
    for (const event of signals.items) this.signal(event,now);
    for (const event of turns) {
      if (immediate.has(event.action) && ["success","failed"].includes(event.status)) {
        this.turn(event,now);
        this.signal(event,now);
      }
      if (event.action==="rate_limit") this.signal(event,now);
    }
    this.sql.exec("UPDATE activity_slack_state SET cursor=?,signal_cursor=?,last_tick=? WHERE id=1",feed.nextCursor,signals.nextCursor || 0,now);
    // 08:00 Asia/Shanghai is 00:00 UTC. Catch up missed reports one day per tick within the retention window.
    const due=dayString(now-DAY);
    const report=info.report_day ? nextDay(info.report_day) : due;
    const oldest=dayString(now-(RETENTION-DAY));
    const day=report<oldest ? oldest : report;
    if (day<=due) {
      const midnight=Date.parse(day+"T00:00:00+08:00");
      const deliveries=this.store.one(`SELECT COUNT(*) FILTER(WHERE state='sent') AS sent,
        COUNT(*) FILTER(WHERE state='failed') AS failed FROM activity_slack_queue WHERE finished>=? AND finished<?`,midnight,midnight+DAY);
      const reports=renderDaily(day,this.activity.daily(day),this.status(),deliveries,this.base);
      reports.forEach((body,page)=>this.enqueue("daily/"+day+"/"+page,body,now));
      this.sql.exec("UPDATE activity_slack_state SET report_day=? WHERE id=1",day);
    }
    if (now-info.cleaned>=DAY) {
      this.sql.exec("UPDATE activity_slack_queue SET state='failed',lease=NULL,body='',finished=? WHERE state='pending' AND created<?",now,now-RETENTION);
      this.sql.exec("DELETE FROM activity_slack_queue WHERE finished<?",now-RETENTION);
      this.sql.exec("DELETE FROM activity_slack_issues WHERE COALESCE(resolved,started)<?",now-RETENTION);
      this.sql.exec("UPDATE activity_slack_state SET cleaned=? WHERE id=1",now);
    }
    this.operations(now);
  }

  currentAlert({token,created}) {
    const [prefix,kind,ref,seq]=token.split("/");
    if (prefix!=="ops" || !["retrying","failed","paused","reminder"].includes(kind)) return true;
    const event=this.activity.latestEvent(ref);
    if (!event || event.status==="success") return false;
    if (kind==="retrying" || kind==="failed") {
      return event.seq===Number(seq) && event.status===(kind==="retrying"?"pending":"failed");
    }
    // A pause notice may have been composed while the job was already resuming.
    return event.at<=created;
  }

  claim(urgentOnly=false) {
    const now=this.now();
    return this.store.storage.transactionSync(()=>{
      if (this.store.one("SELECT next_send FROM activity_slack_state WHERE id=1").next_send>now) return null;
      const lease=crypto.randomUUID();
      // Preserve leases and destination-wide backoff. Re-check the latest state
      // before sending an alert, including after a failed in-flight request.
      for (;;) {
        const item=this.store.one(`UPDATE activity_slack_queue SET lease=?, tries=tries+1, due=?
          WHERE id=COALESCE(
            (SELECT id FROM activity_slack_queue WHERE state='pending' AND tries>0 ORDER BY id LIMIT 1),
            (SELECT id FROM activity_slack_queue WHERE state='pending' AND token GLOB 'ops/*'
              AND (token GLOB 'ops/failed/*' OR token GLOB 'ops/paused/*' OR token GLOB 'ops/retrying/*' OR token GLOB 'ops/reminder/*')
              ORDER BY id LIMIT 1),
            (SELECT id FROM activity_slack_queue WHERE state='pending' AND token GLOB 'ops/*' ORDER BY id LIMIT 1),
            (SELECT id FROM activity_slack_queue WHERE state='pending' AND ?=0 ORDER BY id LIMIT 1)) AND due<=?
          RETURNING id,body,tries,token,created`,lease,now+MINUTE,Number(urgentOnly),now);
        if (!item) return null;
        if (!this.currentAlert(item)) {
          this.sql.exec("UPDATE activity_slack_queue SET state='superseded',finished=?,lease=NULL,body='' WHERE id=?",now,item.id);
          continue;
        }
        this.sql.exec("UPDATE activity_slack_state SET last_attempt=?,next_send=? WHERE id=1",now,now+SECOND);
        return {...item,lease};
      }
    });
  }

  async transmit(item) {
    try {
      const response=await this.send(this.url,{method:"POST",redirect:"manual",signal:AbortSignal.timeout(5000),
        headers:{"Content-Type":"application/json"},body:JSON.stringify({text:item.body,mrkdwn:false,unfurl_links:false,unfurl_media:false})});
      if (response.status===200) return await acknowledged(response) ? {ok:true} : {code:"upstream"};
      void response.body?.cancel().catch(()=>{});
      if (response.status>=300 && response.status<400) return {code:"redirect_rejected",permanent:true};
      if (response.status===429) {
        const retry=response.headers.get("retry-after");
        const retrySeconds=retry && /^\d+$/.test(retry) ? Number(retry) : 60;
        return {code:"rate_limit",delay:Math.min(RETENTION,Math.max(SECOND,retrySeconds*SECOND))};
      }
      if ([403,404,410].includes(response.status)) return {code:"webhook_unavailable",delay:60*MINUTE};
      if (response.status>=500 || response.status===408) return {code:"upstream"};
      return {code:"payload_rejected",permanent:true};
    } catch {
      return {code:"connection"};
    }
  }

  finish(item,result) {
    const now=this.now();
    this.store.storage.transactionSync(()=>{
      const dead=!result.ok && result.permanent;
      const delay=result.delay ?? Math.min(6*60*MINUTE,MINUTE * 2 ** Math.min(10,item.tries-1));
      const updated=this.sql.exec(`UPDATE activity_slack_queue SET state=?,lease=NULL,due=?,finished=? WHERE id=? AND lease=? RETURNING id`,
        result.ok?"sent":dead?"failed":"pending",now+delay,result.ok || dead ? now : null,item.id,item.lease).toArray();
      if (!updated.length) return;
      if (result.ok) this.sql.exec("UPDATE activity_slack_state SET last_delivered=?,last_error=NULL WHERE id=1",now);
      else this.sql.exec("UPDATE activity_slack_state SET last_error=?,next_send=MAX(next_send,?) WHERE id=1",result.code,
        // A credential outage or transport throttling affects this whole destination.
        result.permanent ? now : now+delay);
    });
  }

  async tick() {
    const now=this.now();
    this.store.storage.transactionSync(()=>this.collect(now));
    await this.drain();
  }

  async drain(urgentOnly=false) {
    if (!this.url) return;
    for (let i=0;i<8;i++) {
      if (urgentOnly) {
        if (!this.store.one("SELECT 1 FROM activity_slack_queue WHERE state='pending' AND token GLOB 'ops/*' LIMIT 1")) return;
        const delay=this.store.one("SELECT next_send FROM activity_slack_state WHERE id=1").next_send-this.now();
        if (delay>SECOND) return;
        if (delay>0) await this.sleep(delay);
      }
      const item=this.claim(urgentOnly);
      if (!item) return;
      const result=await this.transmit(item);
      this.finish(item,result);
      if (!result.ok || i===7 || !this.store.one("SELECT 1 FROM activity_slack_queue WHERE state='pending' AND due<=? LIMIT 1",this.now())) return;
      if (!urgentOnly) await this.sleep(SECOND);
    }
  }
}
