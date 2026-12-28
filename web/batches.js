import {asDataURL, preparePicture, putPicture, readPicture, removePicture} from './pictures.js';
import {openPhotoDraft} from './photo-drafts.js';
import {fetchPrivate, replyDraftPrefix, tabHasUser, tabUserCycle} from './session-data.js';
import {beginLoading, loadModule} from './loading.js';
import {renderAnswer} from './render.js';
import {questionBody} from './question-body.js';
import {operationFeedback} from './operation-feedback.js';
import {evidencePage, sourcePages, transcriptionLabel} from './question-source.js';

const names = {exam:'上传考卷', homework:'批改作业'};
const labels = {wrong:'错题', correct:'正确', uncertain:'待确认', suggestion:'建议', dismissed:'已更正'};
const phases = {queued:'等待处理', processing:'正在核对', failed:'处理暂停', ready:'已完成'};
const esc = text => String(text ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#'+name+'"></use></svg>';
const stamp = new Intl.DateTimeFormat('zh-CN', {month:'numeric', day:'numeric'});
const limit = 12;
const imageAccept = 'image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif';
const pickerAccept = imageAccept+',application/pdf,.pdf';
const link = (kind,id='') => '#' + kind + (id ? '/' + encodeURIComponent(id) : '');
const busy = batch => ['processing','queued'].includes(batch?.status);
const number = item => /^\d+[a-z]?$/i.test(item.number) ? '第 '+item.number+' 题' : item.number || '此题';
const inkPage = item => item.inkPage || item.page;
const count = (batch, status) => (batch.items || []).filter(item => item.status === status).length;
const checkedVerdict = row => !row.provisional && ['correct','wrong'].includes(row.status);
const singleAction = batch => ['confirm','correct','recheck'].includes(batch?.progress?.action);
export const awaitingReport = batch => (busy(batch) || batch?.status==='failed') && !singleAction(batch);

export function statusText(batch) {
  const step=batch.progress || {};
  const queue=Number.isSafeInteger(step.queuePosition) && step.queuePosition>0 ? '排队第 '+step.queuePosition+' 位' : '';
  if (batch.issue==='access_hold') return '作答已保存，等待服务恢复';
  if (singleAction(batch)) {
    if (!busy(batch)) return phases[batch.status] || '';
    if (step.action==='recheck') {
      const target=step.itemNumber ? number({number:step.itemNumber}) : '原作答';
      if (batch.status==='processing') return '正在复核'+target;
      return step.retrying?'复核进度已保留，稍后自动继续':target+'已申请复核，'+(queue || '等待处理');
    }
    const item=step.itemNumber ? number({number:step.itemNumber})+'的' : '';
    const work=item+(step.action==='correct'?'订正':'作答');
    if (batch.status==='processing') return '正在核对'+work;
    return step.retrying?'已保留进度，稍后自动继续':work+'已收到，'+(queue || '等待核对');
  }
  if (batch.status==='ready') return phases.ready;
  const homework=batch.kind==='homework';
  const verb=homework?'批改':'核对';
  // A stream snapshot may include provisional answers which can still be withdrawn.
  const snapshots=homework && Array.isArray(step.verifiedItems) && step.verifiedItems;
  const count=snapshots?.length ? snapshots.filter(checkedVerdict).length : step.reviewedCount;
  const total=batch.pageCount ?? batch.pages?.length, done=batch.pagesCompleted;
  const hasPages=step.action==='review' && Number.isSafeInteger(total) && total>0;
  const pages=hasPages && Number.isSafeInteger(done) && done>0 && done<=total ? '已核对 '+done+' / '+total+' 页' : '';
  const reading=homework && Number.isSafeInteger(step.readCount) && step.readCount>(count||0);
  const itemCount=reading ? '已读到 '+step.readCount+' 个小问' :
    Number.isSafeInteger(count) && count>0 ? '已'+verb+' '+count+' 个小问' : '';
  const confirmed=[pages,itemCount].filter(Boolean).join(' · ');
  if (batch.status==='failed') return ['处理暂停',confirmed].filter(Boolean).join(' · ');
  if (batch.status==='queued') {
    const message=step.retrying?'已保留进度，稍后自动继续':queue || '等待'+verb;
    if (!hasPages && !confirmed && !step.retrying) return '已收到，'+message;
    return [confirmed || (hasPages && !step.retrying ? '已收到 '+total+' 页' : ''),message].filter(Boolean).join(' · ');
  }
  if (pages) return confirmed;
  return [hasPages && !confirmed ? '已收到 '+total+' 页' : '',homework?'正在批改作业':'正在核对考卷',confirmed].filter(Boolean).join(' · ');
}

export function historyStatus(batch) {
  if (batch.status!=='ready') return statusText(batch);
  const pending=batch.uncertainCount ?? count(batch,'uncertain');
  const wrong=batch.wrongCount ?? count(batch,'wrong');
  return [pending && pending+' 处待确认',wrong && wrong+' 道错题'].filter(Boolean).join(' · ') || '已完成';
}

// Track only tasks seen in this login. Do not mark old, already finished reports unread.
export function updateBatchWatch(watch,batches,visibleId) {
  for (const b of batches) {
    if (!b.id || !['exam','homework'].includes(b.kind)) continue;
    if (busy(b)) watch.set(b.id,{kind:b.kind,running:true});
    else if (b.id===visibleId || b.status!=='ready') watch.delete(b.id);
    else if (watch.has(b.id)) watch.set(b.id,{kind:b.kind,running:false});
  }
  const totals={exam:{running:0,unread:0},homework:{running:0,unread:0}};
  for (const row of watch.values()) totals[row.kind][row.running?'running':'unread']++;
  return totals;
}

export function homeworkProgress(batch,expanded=false) {
  if (batch?.kind!=='homework' || !busy(batch) || singleAction(batch) || !Array.isArray(batch.progress?.verifiedItems)) return '';
  const rows=batch.progress.verifiedItems.filter(row=>row && Number.isInteger(row.page) && row.page>0 &&
    typeof row.number==='string' && row.number.trim() && ['correct','wrong','uncertain','suggestion'].includes(row.status));
  if (!rows.length) return '';
  const visible=expanded?rows:rows.slice(0,6);
  if (!expanded && rows.length>visible.length && !visible.some(checkedVerdict)) {
    const checked=rows.find(checkedVerdict);
    if (checked) visible[visible.length-1]=checked;
  }
  return '<section class="batch-live"><h2>逐题进度</h2>'+
    (rows.some(row=>row.provisional===true)?'<p class="batch-meta">初判结果将在整份核对后确认。</p>':'')+
    '<ul>'+visible.map(row=>'<li><span>第 '+row.page+' 页 · '+esc(number(row))+'</span><span class="batch-status"'+(checkedVerdict(row)?' data-review-result':'')+' data-status="'+row.status+'">'+
      (row.provisional===true?'初判 · ':'')+labels[row.status]+'</span></li>').join('')+'</ul>'+
    (rows.length>6?'<button type="button" class="batch-plain" data-more-progress aria-expanded="'+expanded+'">'+
      (expanded?'收起':'查看全部 '+rows.length+' 个小问')+'</button>':'')+'</section>';
}

export function elapsedText(start,now=Date.now(),resumed=false) {
  if (!Number.isSafeInteger(start) || start<=0) return '';
  const seconds=Math.max(0,Math.floor((now-start)/1000));
  const minutes=Math.floor(seconds/60);
  return (resumed?'本轮已用时 ':'已用时 ')+(minutes?minutes+' 分 ':'')+(seconds%60)+' 秒';
}

export function elapsedClock(batch) {
  if (singleAction(batch)) return '';
  const timing=batch.status==='ready' ? batch.reviewTiming : batch.progress;
  if (!Number.isSafeInteger(timing?.startedAt) || timing.startedAt<=0) return '';
  const resumed=Number.isSafeInteger(timing.resumedAt) && timing.resumedAt>timing.startedAt;
  const start=resumed?timing.resumedAt:timing.startedAt;
  if (!busy(batch)) {
    const end=batch.status==='ready' ? timing.completedAt : timing.stoppedAt;
    if (!Number.isSafeInteger(end) || end<start) return '';
    return '<span class="batch-elapsed">'+elapsedText(start,end,resumed)+'</span>';
  }
  return '<span class="batch-elapsed" role="timer" aria-live="off" data-batch-clock="'+start+'"'+
    (resumed?' data-batch-resumed':'')+'>'+elapsedText(start,Date.now(),resumed)+'</span>';
}

export function pauseReason(issue) {
  if (issue==='verification') return '核对结果还不完整，已暂停。原图已保留。';
  if (issue==='service') return '批阅服务暂不可用，原图和已有反馈已保留。请联系管理员，服务恢复后再继续。';
  if (issue==='material') return '请核对题面和作答是否完整，补充清晰页面后再继续。';
  return '处理已暂停，原图和已有反馈已保留。';
}
const transient = error => error?.retryable || error?.name==='TypeError' || error?.name==='TimeoutError';
const backoff = failures => Math.min(30000,1000 * 2 ** Math.min(Math.max(0,failures-1),5));
const retryWait=(base,hint)=>Math.max(base,Number.isFinite(hint)?Math.min(300000,Math.max(0,hint)):0);
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
function serviceMessage(status) {
  if (status===401 || status===403) return '暂时无法访问，请确认当前登录账号。';
  if (status===404) return '找不到这份材料，请返回列表查看。';
  if (status===409) return '材料或题目状态已变化，请重新查看。';
  if (status===413) return '这份材料超过上限，请拆分后上传。';
  if (status===429) return '当前处理的材料较多，请在已有任务完成后提交。';
  if (status===400 || status===415) return '材料信息不完整，请检查文件后提交。';
  return '暂时无法完成，请稍后再试。';
}
// Only messages created by the local file pipeline carry student-facing format or page-limit details.
function fileMessage(error) {
  if (error instanceof RangeError && /^这份 PDF 有 [0-9]+ 页，当前还能添加 [0-9]+ 页。请拆分后上传。$/.test(error.message)) return error.message;
  return localFileMessages.has(error?.message) ? error.message : '无法读取这份文件，请重新选择或拍照上传。';
}
const localFileMessages=new Set([
  '已达到每份 12 页的上限。','请选择 40 MB 以内的非空 PDF。','这份 PDF 已加密。请先解锁，或上传各页的照片。',
  '无法读取这份 PDF。请重新导出，或拍照上传。','所选页数超出可用位置，请分开上传。',
  '请选择一张非空的题图。','题图超过 30 MB，请先裁剪到题目区域。','无法读取这张题图，请重新选图。',
  '题图尺寸无法处理，请先裁剪到题目区域。','题图无法解码，请换一张图片或重新拍照。','当前浏览器无法处理题图。',
  '拍照编辑暂时无法打开，请重试或选择文件。','请选择 JPG、PNG 或 WebP 格式的图片。',
  '此浏览器无法打开 HEIF/HEIC，请用系统相机拍照或选择 JPG 图片。','图片无法读取，请重新拍摄或选图。',
  '图片超过 30 MB，请先裁剪或选择较小的照片。','图片尺寸无法处理，请先裁剪或选择较小的照片。'
]);

function chooseFiles(accept, multiple, consume) {
  const field = document.createElement('input');
  field.type = 'file';
  field.accept = accept;
  field.multiple = multiple;
  field.addEventListener('change', () => { if (field.files.length) consume(Array.from(field.files)); }, {once:true});
  field.click();
}

export function replyKey(batchKey,action,itemId) {
  return batchKey+'.response.'+action+'.'+encodeURIComponent(itemId);
}

export function markerPosition([x,y,width,height]) {
  // Coordinates are fractions of the original page, including in the zoom view.
  // Keep the button outside short answers and anchor it away from page edges.
  const right=1-x-width, below=1-y-height;
  const horizontal=x>right?'right':'left', vertical=y>below?'bottom':'top';
  const outside='calc(100% + 9px)';
  if (Math.max(x,right)>=.25) {
    if (Math.min(y,below)>.15) return {[horizontal]:outside,top:'50%',transform:'translateY(-50%)'};
    return {[horizontal]:outside,[vertical]:'0'};
  }
  if (Math.max(y,below)>=.15) return {[horizontal]:'0',[vertical]:outside};
  // A nearly full-page box leaves no reliable outside space for a button.
  return {[horizontal]:'4px',[vertical]:'4px'};
}

export function recheckSummary(item) {
  const last=item.rechecks?.at(-1);
  if (!last) return '';
  if (last.status==='uncertain') return '复核还需补充证据'+(item.status==='uncertain'?'':'，暂保留原判');
  if (last.previous.status===last.status) return '复核后维持原判';
  return '复核后改判为'+labels[last.status];
}

function recheckHistory(item) {
  const last=item.rechecks.at(-1);
  const entries=item.rechecks.map(entry=>{
    const prior=entry.previous;
    return '<li><small>原判 · '+esc(labels[prior.status])+'</small>'+
      (prior.studentAnswer?renderAnswer(prior.studentAnswer):'')+renderAnswer(prior.feedback)+
      (entry.text?'<small>补充说明</small>'+renderAnswer(entry.text):'')+
      (entry.pictureId?'<button type="button" class="batch-plain" data-confirm-photo="'+esc(entry.pictureId)+'">查看复核图片</button>':'')+
      '<small>复核 · '+esc(labels[entry.status])+'</small>'+
      (entry.studentAnswer && entry.studentAnswer!==prior.studentAnswer?renderAnswer(entry.studentAnswer):'')+
      renderAnswer(entry.feedback)+'</li>';
  });
  return '<div class="batch-recheck"><strong>'+esc(recheckSummary(item))+'</strong>'+
    (last.status==='uncertain' && item.status!=='uncertain'?renderAnswer(last.feedback):'')+
    (item.recordId && !item.recordRemoved && item.status!=='wrong'?'<p>已移出错题本，学习记录已保留。</p>':'')+'</div>'+
    '<details class="batch-rechecks"><summary>查看原判与复核记录（'+entries.length+'）</summary><ol>'+entries.join('')+'</ol></details>';
}

export function createBatchPages(session, refreshBook) {
  const active = () => tabHasUser(session.userId) && tabUserCycle(session.userId) === session.draftCycle;
  const prefix = replyDraftPrefix(session.userId)+'batches.'+session.draftCycle+'.';
  const drafts = new Map(), images = new Map(), views = new Map();
  const feedback=session.operationFeedback===true?operationFeedback(session.userId,active,prefix+'display-receipts'):null;
  const submissions=new Map();
  if (feedback) {
    const previous=stored(prefix+'upload-starts');
    if (Array.isArray(previous)) for (const entry of previous.slice(-32)) {
      if (!Array.isArray(entry) || typeof entry[0]!=='string') continue;
      const [id,run]=entry;
      if (Number.isSafeInteger(run?.begin) && run.begin<=Date.now() && Date.now()-run.begin<7*86400000) submissions.set(id,{...run,continuous:false});
    }
  }
  function rememberSubmissions() {
    store(prefix+'upload-starts',submissions.size?[...submissions]:null);
  }
  let page, timer, clockTimer, resultObserver, observedNode;

  const shown = p => p === page && active() && !p.host.hidden && (location.hash === link(p.kind,p.id) || !location.hash);
  const watchKey=prefix+'watch', savedWatch=stored(watchKey);
  const watch=new Map(Array.isArray(savedWatch)?savedWatch.filter(row=>Array.isArray(row) && typeof row[0]==='string' &&
    ['exam','homework'].includes(row[1]?.kind) && typeof row[1].running==='boolean'):[]);
  let watchTimer,watchReading=false,watchRevision=0,lastTotals='';
  function watchNeeded() {
    if (!active() || document.hidden || navigator.onLine===false) return false;
    const foreground=page && shown(page) ? page : null;
    // The history view already polls the shared list while it has active tasks.
    if (foreground && !foreground.id && foreground.list?.some(b=>b.kind===foreground.kind && busy(b))) return false;
    return [...watch].some(([id,row])=>row.running && id!==foreground?.id);
  }
  function scheduleWatch(ms=8000) {
    if (watchTimer || watchReading || !watchNeeded()) return;
    watchTimer=setTimeout(async()=>{
      watchTimer=null;
      if (!watchNeeded()) return;
      const revision=watchRevision;
      watchReading=true;
      let next=8000;
      try {
        const {batches}=await request('');
        if (active() && revision===watchRevision) {
          const ids=new Set(batches.map(b=>b.id));
          for (const id of watch.keys()) if(!ids.has(id)) watch.delete(id);
          const finished=batches.some(b=>b.status==='ready' && watch.get(b.id)?.running);
          noteBatches(batches);
          if (finished) void refreshBook();
        }
      } catch (error) {
        next=retryWait(20000,error.retryAfter);
      } finally {
        watchReading=false;scheduleWatch(next);
      }
    },ms);
  }
  function noteBatches(batches,visibleId) {
    if (!active()) return;
    const detail=updateBatchWatch(watch,batches,visibleId);
    const totals=JSON.stringify(detail);
    store(watchKey,watch.size?[...watch]:null);
    if (totals!==lastTotals) {
      lastTotals=totals;
      window.dispatchEvent(new CustomEvent('huihui-batch-status',{detail}));
    }
    if (!detail.exam.running && !detail.homework.running) {clearTimeout(watchTimer);watchTimer=null;}
    else scheduleWatch();
  }

  async function request(path, body, method = 'POST') {
    if (!active()) throw new Error('登录已变化，请重新打开。');
    const response=await fetchPrivate('/api/batches'+path, {
      method:body ? method : 'GET', cache:'no-store', credentials:'same-origin',
      headers:{'X-Notebook-User':session.userId,...(body && {'Content-Type':'application/json'})},
      ...(body && {body:JSON.stringify(body)}), signal:AbortSignal.timeout(30000)
    });
    if (!active()) throw new Error('登录已变化，请重新打开。');
    const data=await response.json().catch(()=>null);
    if (!response.ok) {
      const status=response.status;
      const after=response.headers.get('Retry-After');
      const retryAfter=after==null ? (status===429?10000:0) : /^\d+$/.test(after) ? Math.min(300,Number(after))*1000 : Date.parse(after)-Date.now();
      throw Object.assign(new Error(serviceMessage(status)),
        {status,retryable:status>=500 || [408,425,429].includes(status),retryAfter});
    }
    if (path ? !data?.batch?.id : !Array.isArray(data?.batches)) {
      throw Object.assign(new Error('正在确认处理进度…'),{retryable:true});
    }
    return data;
  }
  function store(key,value) {
    if (!active()) return;
    try {
      if (value) sessionStorage.setItem(key,JSON.stringify(value));
      else sessionStorage.removeItem(key);
    } catch {}
  }
  function stored(key) {
    try { return JSON.parse(sessionStorage.getItem(key) || 'null'); } catch {return null;}
  }
  function draftFor(kind, id) {
    const key = prefix+kind+'.'+id;
    if (drafts.has(key)) return drafts.get(key);
    const cache = openPhotoDraft(session.userId,session.draftCycle,active,{key:key+'.pages',limit});
    let title = '';
    try { title = sessionStorage.getItem(key+'.title') || ''; } catch {}
    const d = {key,cache,title,photos:cache.initial.map(photo=>({...photo,phase:'restoring'})),message:'',busy:false};
    drafts.set(key,d);
    d.intent=stored(key+'.intent');
    d.paused=Boolean(d.intent && stored(key+'.paused'));
    d.ready=Promise.all(d.photos.map(photo=>restorePhoto(cache,photo,d)));
    return d;
  }
  async function restorePhoto(cache,photo,d,reply=false,stillWanted=()=>d.photos.includes(photo)) {
    try {
      const local=await cache.read(photo.id).catch(()=>null);
      if (local?.bytes) {
        photo.jpeg=new Blob([local.bytes],{type:'image/jpeg'});
        if (local.originalBytes) photo.original=new Blob([local.originalBytes],{type:local.originalType});
        photo.url=await asDataURL(photo.jpeg);
        if (!reply) photo.thumb=URL.createObjectURL(photo.jpeg);
      } else if (photo.staged) {
        // The server already owns these bytes. A receipt can be resumed while the thumbnail reconnects.
        void source(photo.id).then(url=>{photo.url=url;}).catch(error=>{
          if (active() && stillWanted() && error.status===404) {
            photo.phase='failed';photo.staged=false;cache.order(reply?[photo]:d.photos);
          }
        }).finally(()=>{if (page?.draft===d) show(page);});
      } else throw Error();
      photo.phase='ready';
    } catch {photo.phase='failed';}
  }
  function remember(d) {
    d.cache.order(d.photos);
    try {
      if (d.title) sessionStorage.setItem(d.key+'.title', d.title);
      else sessionStorage.removeItem(d.key+'.title');
    } catch {}
  }
  function reset(d) {
    const ids = d.photos.map(photo=>photo.id);
    for (const photo of d.photos) if (photo.thumb) URL.revokeObjectURL(photo.thumb);
    d.photos=[]; d.title=''; d.nameOpen=false; d.cache.accepted(); remember(d);
    void d.cache.remove(ids);
  }
  function retire(d, photo) {
    if (photo.thumb) URL.revokeObjectURL(photo.thumb);
    void d.cache.remove([photo.id]);
    if (photo.staged && active()) void removePicture(photo.id).catch(()=>{});
  }
  function refreshClocks(p) {
    clearTimeout(clockTimer);
    if (!shown(p) || document.hidden) return;
    const clocks=p.host.querySelectorAll('[data-batch-clock]');
    if (!clocks.length) return;
    for (const clock of clocks) {
      const text=elapsedText(Number(clock.dataset.batchClock),Date.now(),clock.hasAttribute('data-batch-resumed'));
      if (text!==clock.textContent) clock.textContent=text;
    }
    clockTimer=setTimeout(()=>refreshClocks(p),1000);
  }
  function observeResult(p) {
    if (!feedback || !p.id || !shown(p) || document.hidden || typeof IntersectionObserver!=='function') return;
    const startedAt=p.batch?.progress?.startedAt ?? p.batch?.reviewTiming?.startedAt;
    const nodes=p.host.querySelectorAll('[data-review-result]');
    const node=nodes[0];
    if (!node || !startedAt || p.seenRun===startedAt || node===observedNode) return;
    resultObserver?.disconnect();
    observedNode=node;
    resultObserver=new IntersectionObserver(entries=>{
      if (!shown(p) || document.hidden || observedNode!==node ||
          !entries.some(e=>e.target.isConnected && p.host.contains(e.target) && e.isIntersecting && e.intersectionRect.width && e.intersectionRect.height)) return;
      const run=submissions.get(p.id);
      const matching=run?.startedAt===startedAt;
      feedback.enqueueBody(p.id+'/'+startedAt+'/visible',{batchId:p.id,startedAt,signal:'batch_result_visible',
        mode:matching && run.continuous?'continuous':'returned',elapsedMs:matching?Math.max(0,Date.now()-run.begin):null});
      if (matching) {submissions.delete(p.id);rememberSubmissions();}
      p.seenRun=startedAt;
      resultObserver.disconnect();
    });
    for (const el of nodes) resultObserver.observe(el);
  }

  function show(p) {
    if (!shown(p)) return;
    p.finish?.();
    const oldSheet=p.host.querySelector('[data-sheet]');
    const expanded=p.host.dataset.batchView===link(p.kind,p.id)
      ? [...p.host.querySelectorAll('.batch-item details[open]')].map(el=>[el.closest('[data-item]').dataset.item,el.className]) : [];
    const oldFocus=document.activeElement;
    let selector,selection;
    if (p.host.dataset.batchView===link(p.kind,p.id) && p.host.contains(oldFocus)) {
      if (oldFocus.matches('a[href]')) selector='a[href="'+CSS.escape(oldFocus.getAttribute('href'))+'"]';
      else {
        const attrs=Array.from(oldFocus.attributes || []).filter(a=>a.name.startsWith('data-'));
        if (attrs.length) selector=attrs.map(a=>'['+a.name+'="'+CSS.escape(a.value)+'"]').join('');
        const item=oldFocus.closest('[data-item]');
        if (item && selector) selector='[data-item="'+CSS.escape(item.dataset.item)+'"] '+selector;
      }
      if (oldFocus.matches('input[type=text],textarea')) selection=[oldFocus.selectionStart,oldFocus.selectionEnd];
    }
    const d=p.draft;
    p.host.dataset.batchView=link(p.kind,p.id);
    p.host.innerHTML = '<section class="batch-wrap">'+(p.id ? detail(p) : landing(p))+'</section>';
    for (const [item,section] of expanded) {
      const el=p.host.querySelector('[data-item="'+CSS.escape(item)+'"] details.'+CSS.escape(section));
      if (el) el.open=true;
    }
    refreshClocks(p);
    observeResult(p);
    const wait=p.host.querySelector('[data-reading]');
    if (wait) p.finish=beginLoading(wait,{status:wait,message:p.id?'正在打开…':'正在读取…'});
    const viewer = p.host.querySelector('[data-sheet]');
    if (viewer && oldSheet?.dataset.picture===viewer.dataset.picture && oldSheet.querySelector('img')) {
      viewer.replaceWith(oldSheet);
      oldSheet.querySelectorAll('.batch-ink').forEach(node=>node.remove());
      oldSheet.append(...pageMarkers(p));
      revealMark(oldSheet);
    } else if (viewer && viewer.getClientRects().length) void drawPage(p,viewer);
    if (p.id && p.form) {
      const field=p.host.querySelector('[data-response]');
      if (field) field.value=p.form.text;
    }
    if (!p.id && d.title) p.host.querySelector('[data-title]').value=d.title;
    if (selector) {
      const next=p.host.querySelector(selector);
      if (next && !next.disabled) {next.focus({preventScroll:true});if(selection) next.setSelectionRange(...selection);}
    }
  }

  function uploader(p, append=false) {
    const d=p.draft, available=limit-(append ? p.batch?.pages?.length || 0 : 0);
    const disabled=d.busy || d.intent ? ' disabled' : '';
    const tiles=d.photos.map((photo,i)=>{
      const desc=photo.phase==='failed' ? '请替换此页' : photo.phase==='uploading' ? '上传中' : photo.staged ? '已上传' : photo.phase==='restoring' ? '恢复中' : '';
      const action=(key,title,off=false)=>'<button type="button" data-edit="'+key+'" data-index="'+i+'" aria-label="'+title+'第 '+(i+1)+' 页"'+(off||disabled?' disabled':'')+'>'+title+'</button>';
      const expanded=p.morePhoto===photo.id,moreId='batch-more-'+p.kind+'-'+i;
      return '<li><button type="button" class="batch-tile" data-edit="adjust" data-index="'+i+'" aria-label="调整第 '+(i+1)+' 页"'+(!photo.url || disabled?' disabled':'')+'>'+
        (photo.url?'<img alt="" src="'+esc(photo.thumb || photo.url)+'">':'第 '+(i+1)+' 页')+'</button>'+
        '<button class="batch-options" type="button" data-more data-index="'+i+'" aria-label="第 '+(i+1)+' 页更多操作" aria-expanded="'+expanded+'" aria-controls="'+moreId+'"'+disabled+'>'+
        '<span>第 '+(i+1)+' 页 '+esc(desc)+'</span><span aria-hidden="true">···</span></button>'+
        '<div class="batch-tools batch-extra" id="'+moreId+'"'+(expanded?'':' hidden')+'>'+
        action('prev','前移',i===0)+action('next','后移',i===d.photos.length-1)+action('rotate','旋转',!photo.url)+
        (photo.original?action('restore','恢复原图'):'')+action('retake','重拍')+action('replace','替换')+action('remove','移除')+'</div></li>';
    }).join('');
    const total=d.photos.length, room=total<available;
    const camera='<button type="button" class="'+(total?'batch-plain':'batch-primary')+'" data-camera'+disabled+'>'+(total?'继续拍':'拍照')+'</button>';
    const pick='<button class="batch-select" data-pick type="button"'+disabled+'>'+(total?'继续添加':'选择文件')+'</button>';
    return '<section class="batch-compose" aria-label="上传页面"><div class="batch-drop" data-drop>'+
      (total?'<ol class="batch-tiles">'+tiles+'</ol><div class="batch-pick"><span class="batch-meta">点缩略图调整，点页码排序</span>'+(room?pick:'')+'</div>':
        '<div class="batch-drop-icon">'+icon(append || p.kind==='exam'?'exam-icon':'homework-icon')+'</div>'+
        '<div class="batch-pick">'+camera+pick+'</div><p class="batch-meta">支持照片和 PDF，最多 '+available+' 页</p>')+'</div>'+
      (!append?'<details class="batch-name"'+(d.nameOpen?' open':'')+'><summary>'+(d.title?'修改名称':'添加名称 <small>选填</small>')+'</summary>'+
        '<input type="text" aria-label="名称" maxlength="80" data-title autocomplete="off" placeholder="'+(p.kind==='exam'?'例如：数学期中考试':'例如：今天的英语作业')+'"'+disabled+'></details>':'')+
      '<div class="batch-submit"><p class="batch-notice" role="status">'+esc(d.message)+'</p>'+
      (total?'<div class="batch-foot"><span class="batch-meta">已选 '+total+'/'+available+' 页</span>'+(room?camera:'')+
        '<button class="batch-primary" data-submit type="button"'+(disabled||d.photos.some(ph=>ph.phase==='restoring')?' disabled':'')+'>'+
        (append?'提交补充页':p.kind==='exam'?'开始整理':'开始批改')+'</button></div>':'')+'</div></section>';
  }
  function receiptNotice(p) {
    if (!p.draft.intent || (!p.draft.paused && !(p.failures>=3))) return '';
    const standalone = p.draft.intent.action==='retry';
    const note = p.draft.paused ? '已暂停确认回执。已发送的任务仍会继续处理。' : standalone ? p.draft.message : '';
    return '<div class="batch-receipt">'+(note?'<p role="status">'+esc(note)+'</p>':'')+
      '<button class="batch-plain" type="button" data-receipt>'+ (p.draft.paused?'继续确认':'稍后确认')+'</button></div>';
  }
  function historyBlock(p) {
    const exam=p.kind==='exam';
    const recent=p.list?.filter(b=>b.kind===p.kind) || [];
    const list=recent.map(b=>'<li><a href="'+link(p.kind,b.id)+'"><span><strong>'+esc(b.title || (exam?'考卷':'作业'))+
      '</strong><small>'+esc(stamp.format(b.created))+' · '+(b.pageCount || b.pages?.length || 0)+' 页</small></span><span class="batch-meta batch-history-progress">'+
      '<span>'+(watch.get(b.id)?.running===false?'<span class="batch-unread">新报告</span> ':'')+esc(historyStatus(b))+'</span>'+elapsedClock(b)+'</span></a></li>').join('');
    return '<section class="batch-history"><h2>'+(exam?'最近考卷':'最近作业')+'</h2><p role="status" class="batch-connection" data-connection>'+esc(p.connection || (p.list && p.readError) || '')+'</p>'+
      (list?'<ul>'+list+'</ul>':'<p class="batch-meta"'+(!p.list && !p.readError?' data-reading role="status"':'')+'>'+(p.readError ? esc(p.readError)+' <button class="batch-plain" data-refresh>重试</button>' : p.list ? '上传后的'+(exam?'考卷':'作业')+'会出现在这里。':'')+'</p>')+'</section>';
  }

  function landing(p) {
    return '<header class="batch-header"><h1>'+names[p.kind]+'</h1><p>'+(p.kind==='exam'?'把试卷和答题卡一起上传，错题会按题号整理。':'拍下写好的作业，在原图上查看批改和订正。')+'</p></header>'+uploader(p)+receiptNotice(p)+historyBlock(p);
  }
  function detail(p) {
    const b=p.batch;
    const back='<a class="batch-back" href="'+link(p.kind)+'">‹ '+names[p.kind]+'</a>';
    if (!b) return back+'<header class="batch-header"><h1>'+names[p.kind]+'</h1></header><p role="status"'+(p.readError || p.connection?'':' data-reading')+'>'+esc(p.readError || p.connection)+'</p>'+(p.readError?'<button class="batch-plain" data-refresh>重试</button>':'');
    const pages=b.pages || [], wrong=count(b,'wrong'), unclear=count(b,'uncertain');
    const jump=(status,n,label)=>n?'<button type="button" data-jump="'+status+'">'+n+label+'</button>':'';
    const summary=b.status!=='ready'?esc(statusText(b)):'已核对 '+(b.items?.length || 0)+' 题';
    const jumps=b.status==='ready'?jump('wrong',wrong,' 道错题')+jump('uncertain',unclear,' 处待确认'):'';
    let html=back+'<header class="batch-header batch-heading"><h1>'+esc(b.title || names[p.kind])+'</h1>'+
      '<div class="batch-progress-line"><span data-batch-progress'+(b.status==='ready'?' data-review-result':'')+' role="status" aria-atomic="true">'+summary+'</span>'+
      jumps+elapsedClock(b)+'</div></header>';
    if (b.issue==='access_hold') {
      html+='<p class="batch-report-note">恢复后会继续核对这次提交，你可以先离开。</p>';
    } else if (b.status==='failed') {
      const issue=b.issue;
      const materialAction=pages.length<limit ? '<button type="button" class="batch-select" data-append>补充页面</button>' :
        '<a class="batch-select" href="'+link(p.kind)+'">重新选择材料</a>';
      html+='<div class="batch-warning"><p>'+pauseReason(issue)+'</p>'+
        (issue==='material'?materialAction:'<button data-retry class="batch-select"'+(p.draft.intent?' disabled':'')+'>'+ (p.draft.intent?'正在继续…':'继续处理')+'</button>')+'</div>';
    }
    html+='<p role="status" class="batch-connection" data-connection>'+esc(p.readError || p.connection || p.actionNotice || '')+'</p>';
    if (pages.length && !p.append && !busy(b) && b.issue!=='access_hold' && b.issue!=='material' && pages.length<limit) html+='<button type="button" class="batch-plain batch-append" data-append>＋ 补充页面</button>';
    if (p.append) html+='<div class="batch-section-head"><h2>补充页面</h2><button class="batch-plain" data-append>收起</button></div>'+uploader(p,true);
    if (awaitingReport(b)) {
      if (busy(b)) {
        html+='<div data-page-progress>'+pageProgress(b)+'</div><p class="batch-report-note">可以先去做别的题。'+(p.kind==='exam'?'整份考卷核对完成后，报告会显示在这里。':'返回这里即可查看最新进度。')+'</p>';
        if (p.kind==='homework') html+='<div data-live-results>'+homeworkProgress(b,Boolean(p.moreProgress))+'</div>';
      }
      if (b.status==='failed' && pages.length) {
        html+='<button class="batch-plain" type="button" data-view-sheets aria-expanded="'+Boolean(p.viewSheets)+'">'+(p.viewSheets?'收起原图':'查看已上传的原图')+'</button>';
        if (p.viewSheets) html+=originalPages(p);
      }
      return html+receiptNotice(p);
    }
    const items=b.items || [], actionable=items.filter(it=>['wrong','uncertain','suggestion'].includes(it.status));
    const archived=items.filter(it=>!actionable.includes(it));
    if (p.selected!=='' && !items.some(it=>it.id===p.selected)) p.selected=actionable[0]?.id;
    if (pages.length) html+='<button type="button" class="batch-plain batch-mobile-pages" data-mobile-pages aria-expanded="'+Boolean(p.mobilePages)+'">'+(p.mobilePages?'收起原图':'查看整份原图 · '+pages.length+' 页')+'</button>';
    html+='<div class="batch-result'+(p.mobilePages?' show-pages':'')+'">';
    if (pages.length) html+=originalPages(p);
    html+='<section class="batch-findings"><h2>'+(p.kind==='exam'?'错题与反馈':'批改反馈')+'</h2>'+
      (actionable.length?actionable.map(it=>card(p,it)).join(''):'<p class="batch-meta">'+(items.length?'这次没有需要订正的题目。':'未识别到可核对的作答，请补充清晰的题面或答题卡。')+'</p>');
    if (archived.length) html+='<details class="batch-other"'+(p.showAll?' open':'')+'><summary>'+(archived.every(it=>it.status==='correct')?'正确 ':'其余 ')+archived.length+' 题</summary>'+archived.map(it=>card(p,it)).join('')+'</details>';
    return html+'</section></div>'+receiptNotice(p);
  }
  function pageProgress(b) {
    const total=b.pageCount ?? b.pages?.length, done=b.pagesCompleted;
    if (!Number.isInteger(total) || !Number.isInteger(done) || done<=0 || done>total || singleAction(b)) return '';
    return '<progress class="batch-meter" aria-label="已核对页数" max="'+total+'" value="'+done+'"></progress>';
  }
  function markSwitch(p) {
    return '<button type="button" class="batch-plain" data-markers aria-pressed="'+!p.hideMarks+'">'+(p.hideMarks?'显示标记':'隐藏标记')+'</button>';
  }
  function originalPages(p) {
    return '<section class="batch-viewer"><div class="batch-section-head"><h2 tabindex="-1">'+esc(p.sheetPurpose || '原图')+'</h2><div>'+(p.highlight?'<button class="batch-plain" data-return-feedback>返回该题</button>':'')+(!awaitingReport(p.batch)?markSwitch(p):'')+'<button class="batch-plain" data-zoom>放大</button></div></div>'+
      '<div class="batch-sheet-scroll"><div class="batch-figure" data-sheet data-picture="'+esc(p.batch.pages[p.pageNo-1]?.pictureId)+'"><p class="batch-meta">正在读取原图…</p></div></div><div class="batch-page-controls"><button data-page="-1" aria-label="上一页"'+(p.pageNo<=1?' disabled':'')+'>‹</button><span>第 '+p.pageNo+' / '+p.batch.pages.length+' 页</span><button data-page="1" aria-label="下一页"'+(p.pageNo>=p.batch.pages.length?' disabled':'')+'>›</button></div></section>';
  }
  function card(p,it) {
    const key=esc(it.id), rectified=it.status==='wrong' && it.corrected, open=p.form?.itemId===it.id, disabled=p.draft.intent || p.batch.status!=='ready';
    const selected=p.selected===it.id;
    const action=it.status==='wrong'?'correct':it.status==='uncertain'?'confirm':null;
    const draft=[action,'recheck'].filter(Boolean).some(kind=>{
      const reply=replyKey(p.draft.key,kind,it.id),value=p.replies.get(reply) || stored(reply);
      return value && (value.text || value.photo || value.pictureId);
    });
    const progress=draft && (!open || !selected) ? '<small>草稿</small>' : '';
    const heading='<article class="batch-item" data-item="'+key+'" tabindex="-1"><button type="button" class="batch-item-head" data-find="'+key+'" aria-expanded="'+selected+'">'+
      '<strong class="batch-number">'+esc(number(it))+'</strong>'+progress+'<span class="batch-status" data-corrected="'+Boolean(rectified)+'" data-status="'+esc(it.status)+'">'+esc(rectified?'已订正':labels[it.status]||'待确认')+'</span></button>';
    if (!selected) return heading+'</article>';
    const blocks=[];
    const sourceLinks=sourcePages(it,p.batch.pages.length).map((n,i)=>'<button type="button" class="batch-plain" data-source-page="'+n+'">'+(i?'题面材料':'题干原图')+' · 第 '+n+' 页</button>');
    const evidence=evidencePage(it);
    if (Number.isInteger(evidence) && evidence>=1 && evidence<=p.batch.pages.length) {
      sourceLinks.push('<button type="button" class="batch-plain" data-locate>作答位置 · 第 '+evidence+' 页</button>');
    }
    if (it.confirmationPictureId) sourceLinks.push('<button type="button" class="batch-plain" data-confirm-photo="'+esc(it.confirmationPictureId)+'">补充的作答图</button>');
    if (it.question) blocks.push('<details class="source-text"><summary>'+transcriptionLabel(it)+'</summary><div class="batch-question">'+renderAnswer(questionBody(it.question,it.number),false,{number:it.number})+'</div></details>');
    if (it.studentAnswer) blocks.push('<div class="batch-answer"><small>你写的</small>'+renderAnswer(it.studentAnswer)+'</div>');
    if (it.feedback) blocks.push('<div class="batch-feedback"><small>'+(it.status==='wrong'?'问题出在':'批改反馈')+'</small>'+renderAnswer(it.feedback)+'</div>');
    if (it.rechecks?.length) blocks.push(recheckHistory(it));
    if (it.corrections?.length) {
      const entries=it.corrections.map(entry=>'<li><small>'+(entry.corrected?'订正正确':'仍需检查')+'</small>'+(entry.text?renderAnswer(entry.text):'')+
        (entry.pictureId?'<button type="button" class="batch-plain" data-correction-photo="'+esc(entry.pictureId)+'">查看订正图</button>':'')+
        (entry.feedback?renderAnswer(entry.feedback):'')+'</li>');
      blocks.push('<details class="batch-corrections"><summary>订正记录（'+entries.length+'）</summary><ol>'+entries.join('')+'</ol></details>');
    } else if (it.correctionFeedback) blocks.push('<div class="batch-corrected"><small>订正反馈</small>'+renderAnswer(it.correctionFeedback)+'</div>');
    const act=(a,text)=>'<button type="button" data-act="'+a+'" class="'+(a==='recheck'?'batch-plain':'batch-select')+'"'+(disabled?' disabled':'')+'>'+text+'</button>';
    const recordLabel=it.status!=='wrong'?'查看学习记录':rectified?'回到原题练习':'问这道题';
    return heading+blocks.join('')+
      '<div class="batch-sources">'+sourceLinks.join('')+'</div>'+
      '<div class="batch-item-actions">'+(!open && action && !rectified?act(action,action==='correct'?'写下订正':'确认手写内容'):'')+
      (it.recordRemoved?'<small>学习记录在回收站中</small>':it.recordId?'<a class="batch-plain" href="#q/'+encodeURIComponent(it.recordId)+'">'+recordLabel+'</a>':'')+
      (!open && it.status!=='dismissed'?act('recheck',it.rechecks?.length?'再次复核':'申请复核'):'')+'</div>'+
      (open?replyForm(p.form,Boolean(p.draft.intent),it):'')+'</article>';
  }
  function replyForm(f,pending,it) {
    const locked=pending || f.working ? ' disabled' : '';
    const cancel='<button type="button" class="batch-plain" data-cancel'+locked+'>';
    const status='<p class="batch-notice" role="status">'+esc(f.error || f.note)+'</p></form>';
    if (f.action==='dismiss') return '<form class="batch-form"><p>撤销这次判定？'+
      (it.recordId?'对应错题会移至回收站，可以还原。':'这道题将不再需要确认。')+'</p>'+
      '<div><button type="submit" class="batch-select"'+locked+'>确认撤销</button>'+cancel+'取消</button></div>'+status;
    const recheck=f.action==='recheck';
    const prompt=recheck?'只复核这道题的原作答':f.action==='correct'?'你的订正':'你实际写的内容';
    const placeholder=recheck?'可直接提交，也可以说明疑点或附图':'写在这里，或拍一张照片';
    return '<form class="batch-form"><label>'+prompt+
      '<textarea data-response'+(pending?' readonly':'')+' rows="2" maxlength="2000" placeholder="'+placeholder+'"></textarea></label>'+
      (f.photo?.url?'<img class="batch-correction-img" src="'+esc(f.photo.url)+'" alt="本次补充的图片">':'')+
      '<div><button type="button" data-response-camera class="batch-plain"'+locked+'>'+(f.photo?'重拍':'拍照')+'</button>'+
      '<button type="button" data-response-pick class="batch-plain"'+locked+'>'+(f.photo?'更换图片':'添加图片')+'</button>'+
      (f.photo?'<button type="button" data-response-remove class="batch-plain"'+locked+'>移除图片</button>':'')+'</div>'+
      '<div>'+cancel+'收起</button><button type="button" class="batch-plain" data-discard'+locked+'>丢弃草稿</button>'+
      '<button type="submit" class="batch-primary"'+locked+'>'+(pending?'提交中…':recheck?'提交复核':f.action==='correct'?'提交订正':'确认手写内容')+'</button></div>'+
      (recheck && ['wrong','uncertain'].includes(it.status)?'<button type="button" class="batch-plain" data-act="dismiss"'+locked+'>手动撤销判定</button>':'')+status;
  }

  async function source(id) {
    if (!images.has(id)) {
      if (images.size >= 16) images.delete(images.keys().next().value);
      const read=async()=>{
        for (let failures=0;active();failures++) {
          try {return await readPicture(id);}
          catch(error) {
            if (!transient(error)) throw error;
            await delay(retryWait(backoff(failures+1),error.retryAfterMs));
          }
        }
        throw Error('登录已变化，请重新打开。');
      };
      images.set(id,read().catch(error=>{images.delete(id);throw error;}));
    }
    const url=await images.get(id);
    if (!url) { images.delete(id); throw Object.assign(new Error('原图暂时无法读取。'),{status:404}); }
    return url;
  }
  function pageMarkers(p) {
    if (p.hideMarks || awaitingReport(p.batch)) return [];
    return (p.batch.items || []).filter(it=>inkPage(it)===p.pageNo && ['wrong','uncertain','suggestion'].includes(it.status) && Array.isArray(it.box) &&
      it.box.length===4 && it.box.every(n=>Number.isFinite(n) && n>=0 && n<=1)).map(it=>{
      const btn=document.createElement('button');
      btn.type='button';
      btn.className='batch-marker';
      Object.assign(btn.style,markerPosition(it.box));
      const rect=document.createElement('div');
      rect.className='batch-ink';
      rect.style.left=(it.box[0]*100)+'%';
      rect.style.top=(it.box[1]*100)+'%';
      rect.style.width=(Math.min(it.box[2],1-it.box[0])*100)+'%';
      rect.style.height=(Math.min(it.box[3],1-it.box[1])*100)+'%';
      btn.dataset.mark=it.id;
      btn.textContent=String(it.number || (p.batch.items || []).indexOf(it)+1).slice(0,9);
      btn.ariaLabel='查看'+number(it)+'的反馈';
      if (p.highlight===it.id) {btn.classList.add('is-current');rect.classList.add('is-current');}
      rect.append(btn);
      return rect;
    });
  }
  function revealMark(node) {
    const mark=node.querySelector('.batch-ink.is-current');
    if (!mark || !node.isConnected) return;
    const box=node.parentElement;
    box.scrollTop=mark.offsetTop+(mark.offsetHeight-box.clientHeight)/2;
    box.scrollLeft=mark.offsetLeft+(mark.offsetWidth-box.clientWidth)/2;
  }
  async function drawPage(p,node) {
    const photo=p.batch.pages[p.pageNo-1];
    if (!photo) return;
    try {
      const url=await source(photo.pictureId);
      if (!shown(p) || !node.isConnected) return;
      const img=document.createElement('img');
      img.onload=()=>revealMark(node);
      img.alt='第 '+p.pageNo+' 页原图'; img.src=url;
      node.replaceChildren(img,...pageMarkers(p));
    } catch {
      if (shown(p) && node.isConnected) node.innerHTML='<button class="batch-plain" data-redraw>重新读取原图</button>';
    }
  }
  function zoom(p,src=p.host.querySelector('[data-sheet] img')?.src, name='第 '+p.pageNo+' 页原图') {
    if (!src || !shown(p)) return;
    const modal=document.createElement('dialog');
    modal.className='batch-zoom'; modal.setAttribute('aria-label','查看原图');
    const sheet=src===p.host.querySelector('[data-sheet] img')?.src && !awaitingReport(p.batch);
    modal.innerHTML='<div>'+(sheet?markSwitch(p):'')+'<button type="button" class="batch-select" data-close>关闭原图</button></div>'+
      '<div class="batch-zoom-scroll"><div class="batch-zoom-layer"><img tabindex="0" role="button" aria-label="放大到原始尺寸" aria-pressed="false" alt="'+esc(name)+'"></div></div>';
    const image=modal.querySelector('img'),layer=image.parentElement;
    if (sheet) {
      layer.append(...pageMarkers(p));
      const toggle=modal.querySelector('[data-markers]');
      toggle.onclick=()=>{
        p.hideMarks=!p.hideMarks;
        toggle.textContent=p.hideMarks?'显示标记':'隐藏标记';
        toggle.setAttribute('aria-pressed',String(!p.hideMarks));
        layer.querySelectorAll('.batch-ink').forEach(node=>node.remove());
        layer.append(...pageMarkers(p));
        p.redrawOnBlur=true;
      };
      layer.onclick=event=>{
        const mark=event.target.closest('[data-mark]');
        if (!mark) return;
        modal.close();selectItem(p,mark.dataset.mark);
      };
      image.onload=()=>revealMark(layer);
    }
    image.src=src;
    const resize=()=>{
      const enlarged=modal.classList.toggle('is-enlarged');
      image.setAttribute('aria-pressed',String(enlarged));
      image.setAttribute('aria-label',enlarged?'适应窗口':'放大到原始尺寸');
      revealMark(layer);
    };
    image.onclick=resize;
    image.onkeydown=event=>{if (event.key==='Enter' || event.key===' ') {event.preventDefault();resize();}};
    modal.querySelector('[data-close]').onclick=()=>modal.close();
    modal.addEventListener('close',()=>{
      modal.remove();
      if(p.redrawOnBlur && shown(p)) {p.redrawOnBlur=false;show(p);}
    },{once:true});
    p.host.append(modal);modal.showModal();
  }
  async function prepare(file, turns=0) {
    return preparePicture(file,crypto.randomUUID(),{longEdge:2800,turns});
  }
  async function cachePhoto(d,ph) {
    try {
      if (!await d.cache.write(ph.id,ph.jpeg,true,ph.original)) throw Error();
    } catch { d.cacheWarning='当前设备无法保存图片草稿，请在关闭前提交。'; }
  }
  function pageBlob(photo) {
    if (photo.jpeg) return photo.jpeg;
    // A pending upload can recover its JPEG from the server after the browser evicts the draft.
    const bytes=Uint8Array.from(atob(photo.url.split(',')[1]),char=>char.charCodeAt(0));
    return new Blob([bytes],{type:'image/jpeg'});
  }
  async function preparePage(file,action,previous,signal) {
    if (action==='restore') {
      const jpeg=previous.original;
      return {id:crypto.randomUUID(),jpeg,url:await asDataURL(jpeg)};
    }
    if (action==='rotate') {
      const current=pageBlob(previous);
      return {...await prepare(current,1),original:previous.original || current};
    }
    const camera=action==='camera' || action==='retake';
    const heif=/^image\/hei[cf]/i.test(file?.type) || /\.hei[cf]$/i.test(file?.name || '');
    if (!camera && action!=='adjust' && !heif) return {...await prepare(file),editorFile:file};

    const studio=await loadModule(new URL('./photo-studio.js',import.meta.url)).catch(()=>{
      throw new Error('拍照编辑暂时无法打开，请重试或选择文件。');
    });
    if (signal.aborted) return null;
    const options={mode:'page',signal};
    const input=action==='adjust' ? previous.editorFile || pageBlob(previous) : file;
    const result=camera ? await studio.takePhoto(options) : await studio.editPhoto(input,options);
    if (!result || signal.aborted || (action==='adjust' && result===input)) return null;
    const ph=await prepare(result);
    ph.editorFile=result;
    const source=studio.originalPhoto(result);
    if (source!==result) {
      // Keep a bounded full-page backup only for a changed image. It shares the output's draft record.
      if (action==='adjust' && previous.original) ph.original=previous.original;
      else {
        const compatible=await studio.compatiblePhoto(source,{signal});
        if (!compatible || signal.aborted) return null;
        if (compatible!==result) ph.original=(await prepare(compatible)).jpeg;
      }
    }
    return ph;
  }
  async function add(p,files,replace=-1,action='pick') {
    const d=p.draft;
    if (d.busy || d.intent || !shown(p)) return;
    const signal=p.visit.signal;
    const current=()=>!signal.aborted && shown(p);
    d.busy=true;
    const errors=[];
    const room=limit-(p.batch?.pages?.length || 0)-d.photos.length+(replace>=0?1:0);
    let added=0;
    try {
      for (const [index,file] of files.entries()) {
        if (!current()) return;
        d.message=action==='pick'?'正在准备文件 '+(index+1)+' / '+files.length+'…':'';show(p);
        if (added>=room) {errors.push('本次最多可添加 '+room+' 页。');break;}
        try {
          const pdf=file?.type==='application/pdf' || /\.pdf$/i.test(file?.name || '');
          const pages=pdf ? await (await loadModule(new URL('./batch-pdf.js',import.meta.url))).pdfPages(file,room-added,(pageIndex,total)=>{
            if (current()) progress(p,'正在准备 PDF 第 '+pageIndex+' / '+total+' 页…');
          }) : [file];
          if (pages.length>room-added || (replace>=0 && pages.length!==1)) throw new Error('所选页数超出可用位置，请分开上传。');
          for (const [pi,pageFile] of pages.entries()) {
            if (!current()) return;
            if (pdf) progress(p,'正在整理第 '+(pi+1)+' / '+pages.length+' 页图像…');
            const previous=d.photos[replace];
            const ph=pdf ? await prepare(pageFile) : await preparePage(pageFile,action,previous,signal);
            if (!current()) return;
            if (!ph) continue;
            ph.phase='ready';ph.thumb=URL.createObjectURL(ph.jpeg);
            if (replace>=0) d.photos.splice(replace,1,ph);
            else d.photos.push(ph);
            added++;remember(d);await cachePhoto(d,ph);
            if (previous) retire(d,previous);
            show(p);
          }
        } catch (error) { if (current()) errors.push('文件 '+(index+1)+'：'+fileMessage(error)); }
      }
    } finally {
      d.busy=false;d.message=[...errors,d.cacheWarning].filter(Boolean).join(' ');show(p);
      if (current() && action==='camera') (p.host.querySelector('[data-camera]') || p.host.querySelector('[data-submit]'))?.focus({preventScroll:true});
      if (current() && replace>=0) p.host.querySelector('[data-index="'+replace+'"][data-edit="adjust"]')?.focus({preventScroll:true});
    }
  }
  function pick(p,previous) {
    const signal=p.visit.signal;
    chooseFiles(previous?imageAccept:pickerAccept,!previous,files=>{
      if (signal.aborted || !shown(p)) return;
      const index=previous?p.draft.photos.indexOf(previous):-1;
      if (!previous || index>=0) void add(p,files,index);
    });
  }
  async function edit(p,index,action) {
    const d=p.draft,ph=d.photos[index];
    if (d.busy || d.intent || !ph || !shown(p)) return;
    if (action==='replace') {pick(p,ph);return;}
    if (['adjust','retake','restore','rotate'].includes(action)) {await add(p,[null],index,action);return;}
    if (action==='remove') { d.photos.splice(index,1);p.morePhoto=null;retire(d,ph); }
    if (action==='prev' || action==='next') {
      const to=index+(action==='prev'?-1:1);
      if (!d.photos[to]) return;
      [d.photos[index],d.photos[to]]=[d.photos[to],ph];
    }
    d.message='';remember(d);show(p);
    const nextIndex=action==='remove' ? Math.min(index,d.photos.length-1) : d.photos.indexOf(ph);
    (p.host.querySelector('[data-index="'+nextIndex+'"][data-more]') || p.host.querySelector('[data-pick]'))?.focus({preventScroll:true});
  }

  function progress(p,message) {
    const d=p.draft;
    d.message=message;
    if (!shown(p)) return;
    const status=p.host.querySelector('.batch-compose .batch-notice');
    if (status) status.textContent=message;
  }
  // Text and image manifests are scoped to the current login, batch, item and action.
  // .form remembers only which editor to reopen. Switching editors never removes a draft.
  function keepForm(p) {
    const f=p.form;
    if (f) {
      const data={action:f.action,itemId:f.itemId,text:f.text,pictureId:f.photo?.id};
      store(f.key,f.text || f.photo ? data : null);
    }
    store(p.draft.key+'.form',f && {action:f.action,itemId:f.itemId});
  }
  async function restoreForm(p,{action,itemId,text='',pictureId}) {
    const key=replyKey(p.draft.key,action,itemId);
    let f=p.replies.get(key);
    if (f) {p.form=f;keepForm(p);return;}
    const saved=stored(key);
    const cache=openPhotoDraft(session.userId,session.draftCycle,active,{key:key+'.photo',limit:1});
    let attachment=cache.initial.find(ph=>ph.id===(saved?.pictureId || pictureId));
    // Upgrade an open draft from the previous single-editor version without copying the image.
    if (!attachment && pictureId && !saved) {
      const previous=p.draft.key+'.reply';
      attachment=stored(previous)?.images?.find(ph=>ph.id===pictureId);
      if (attachment && cache.order([attachment])) store(previous,null);
    }
    p.form=f={action,itemId,key,cache,text:saved?.text ?? text,error:'',working:Boolean(attachment)};
    p.replies.set(key,f);
    if (attachment) f.photo={...attachment};
    else if (saved?.pictureId || pictureId) f.error='附图未能恢复，请重新添加。';
    keepForm(p);
    if (attachment) {
      const photo=f.photo;
      await restorePhoto(cache,photo,p.draft,true,()=>f.photo===photo);
      if (photo.phase==='failed') f.error='附图未能恢复，请重新添加。';
      f.working=false;
      if (p.restored && p.form===f) show(p);
    }
  }
  function detachPhoto(f) {
    const id=f.photo?.id;
    f.photo=null;f.cache.order([]);
    if (id) void f.cache.remove([id]);
  }
  function closeForm(p,discard=false) {
    const f=p.form;
    if (!f) return;
    if (discard) {
      detachPhoto(f);p.replies.delete(f.key);store(f.key,null);
    }
    p.form=null;keepForm(p);
  }
  async function attachReply(p,f,file) {
    if (!f || f.working || p.draft.intent || !shown(p) || p.form!==f) return;
    const signal=p.visit.signal;
    f.working=true;f.error='';f.note='';
    try {
      const studio=await loadModule(new URL('./photo-studio.js',import.meta.url));
      if (signal.aborted || !active()) return;
      const result=file ? await studio.editPhoto(file,{signal}) : await studio.takePhoto({signal});
      if (!result || signal.aborted) return;
      const next=await prepare(result);
      if (!active() || p.form!==f || signal.aborted) return;
      const old=f.photo;
      f.photo=next;
      const remembered=f.cache.order([next]);
      keepForm(p);
      const saved=await f.cache.write(next.id,next.jpeg,true).catch(()=>false);
      if (!remembered || !saved) f.note='本设备无法保存附图草稿，请在关闭前提交。';
      if(old) void f.cache.remove([old.id]);
    } catch(error) { f.error=fileMessage(error); }
    finally { f.working=false;if(p.form===f)show(p); }
  }
  function keepIntent(p, intent) {
    p.draft.intent=intent;
    store(p.draft.key+'.intent',intent);
    p.draft.paused=false;
    store(p.draft.key+'.paused',null);
  }
  function acceptBatch(p,batch) {
    p.batch=p.id ? batch : null;
    for (const view of views.values()) {
      if (!view.id && view.list && view.kind===p.kind) {
        const summary={...batch,pageCount:batch.pages?.length || batch.pageCount};
        delete summary.items;delete summary.pages;
        view.list=[summary,...view.list.filter(row=>row.id!==batch.id)].sort((a,b)=>b.created-a.created);
        if(view!==p && shown(view)) show(view);
      }
    }
  }
  async function sendPending(p) {
    const d=p.draft, task=d.intent;
    if (!task || p.sending || d.paused || !active() || document.hidden) return;
    clearTimeout(p.retryTimer);
    if (navigator.onLine===false) {
      d.message='等待网络连接，恢复后会自动提交。';
      if (p.form) p.form.note=d.message;
      show(p);return;
    }
    if (p.earliestSend>Date.now()) {
      p.retryTimer=setTimeout(()=>void sendPending(p),p.earliestSend-Date.now());return;
    }
    p.sending=true;p.revision++;
    try {
      const pages=task.action==='create' || task.action==='append';
      if (pages) {
        const pending=d.photos.filter(photo=>!photo.staged);
        for (let i=0;i<pending.length;i+=2) {
          if (!active()) return;
          const pair=pending.slice(i,i+2);
          if (pair.some(photo=>!photo.url)) throw Object.assign(new Error('有一页草稿无法读取，请替换后提交。'),{local:true});
          if (!p.failures) progress(p,'正在上传，已完成 '+(d.photos.length-pending.length+i)+' / '+d.photos.length+' 页…');
          const results=await Promise.allSettled(pair.map(async photo=>{
            await putPicture(photo.id,photo.url,{retry:false,retried:Boolean(p.failures)});
            if (active()) { photo.staged=true;remember(d); }
          }));
          const failed=results.find(result=>result.status==='rejected');
          if (failed) throw failed.reason;
          p.failures=0;
        }
      } else if (task.pictureId && !p.form?.photo?.staged) {
        const photo=p.form?.photo;
        if (!photo?.url) throw Object.assign(new Error('附图未能恢复，请重新添加。'),{local:true});
        await putPicture(photo.id,photo.url,{retry:false,retried:Boolean(p.failures)});
        photo.staged=true;p.form.cache.order([photo]);p.failures=0;
      }
      if (!active()) return;
      if (!p.failures) progress(p,'正在确认提交…');
      const creating=task.action==='create';
      const body=creating ? {kind:p.kind,title:task.title,pages:task.pages} : task;
      const tracked=submissions.get(creating?task.requestId:p.id);
      if (pages && tracked?.requestId===task.requestId && tracked.uploadMs==null) {
        tracked.uploadMs=Math.max(0,Date.now()-tracked.begin);rememberSubmissions();
      }
      const path=creating ? '/'+task.requestId : '/'+p.id+'/actions';
      const {batch}=await request(path,body,creating?'PUT':'POST');
      if (!active()) return;
      if (pages && tracked && tracked.requestId===task.requestId) {
        const startedAt=batch.progress?.startedAt ?? batch.reviewTiming?.startedAt;
        if (startedAt) {
          tracked.startedAt=startedAt;rememberSubmissions();
          feedback?.enqueueBody(batch.id+'/'+startedAt+'/upload',{batchId:batch.id,startedAt,signal:'batch_uploaded',elapsedMs:tracked.uploadMs});
        }
      }
      if (pages) {reset(d);p.append=false;}
      else if (task.itemId===p.form?.itemId && task.action===p.form?.action) closeForm(p,batch.actionState!=='already_updated');
      keepIntent(p,null);
      d.message='';p.failures=0;p.readError='';p.connection='';
      p.actionNotice=batch.actionState==='already_updated'?
        (task.action==='recheck'?'上次复核结果已保留。如有新证据，请补充后提交。':'状态已更新，已显示最新进度。'):'';
      delete batch.actionState;
      watchRevision++;
      acceptBatch(p,batch);noteBatches([batch],shown(p)?p.id:null);void refreshBook();
      if (creating && shown(p)) location.hash=link(p.kind,batch.id);
      else startRead(p);
    } catch(error) {
      if (!active()) return;
      if (transient(error)) {
        const fails=p.failures=(p.failures || 0)+1;
        if (error.status===429) d.message='已有材料正在处理，空出后会自动提交。';
        else if (fails>1) d.message='正在自动确认提交，已上传的页面会保留。';
        if (p.form) p.form.note=error.status===429 || fails>1 ? d.message : '';
        const wait=retryWait(backoff(fails),error.retryAfter || error.retryAfterMs);
        p.earliestSend=Date.now()+wait;
        p.retryTimer=setTimeout(()=>void sendPending(p),wait);
      } else {
        keepIntent(p,null);
        d.message=error.local?error.message:serviceMessage(error.status);
        if (p.form) {p.form.error=d.message;p.form.note='';}
        if (task.action==='retry') p.readError=d.message;
      }
    } finally {
      p.revision++;p.sending=false;show(p);
    }
  }
  function submit(p) {
    const d=p.draft;
    if (d.busy || d.intent || !d.photos.length || !shown(p)) return;
    if (d.photos.some(ph=>!ph.staged && !ph.url)) {d.message='请先替换或移除无法读取的页面。';show(p);return;}
    const requestId=d.cache.submission(d.title,d.photos);
    if (feedback) {
      if (submissions.size>=32) submissions.delete(submissions.keys().next().value);
      submissions.set(p.id||requestId,{requestId,begin:Date.now(),continuous:!document.hidden});
      rememberSubmissions();
    }
    keepIntent(p,{action:p.id?'append':'create',requestId,...(!p.id && {title:d.title.trim()}),pages:d.photos.map(ph=>({pictureId:ph.id}))});
    show(p);return sendPending(p);
  }
  function respond(p) {
    const f=p.form;
    if (!f || p.draft.intent || f.working || !shown(p) || f.itemId!==p.selected) return;
    if (f.photo?.phase==='failed') {f.error='请更换或移除无法恢复的附图。';show(p);return;}
    if (!['dismiss','recheck'].includes(f.action) && !f.text.trim() && !f.photo) {
      f.error='请写下作答或添加图片。';show(p);p.host.querySelector('[data-response]')?.focus();return;
    }
    const task={action:f.action,itemId:f.itemId,requestId:crypto.randomUUID(),
      ...(f.text.trim() && {text:f.text.trim()}),...(f.photo && {pictureId:f.photo.id})};
    keepIntent(p,task);f.error='';f.note='正在提交…';show(p);
    return sendPending(p);
  }

  async function sync(p) {
    if (!shown(p) || document.hidden || p.reading || p.sending) return;
    p.reading=true;
    const revision=p.revision;
    let next=0;
    try {
      const data=await request(p.id?'/'+p.id:'');
      if (!shown(p) || revision!==p.revision) return;
      const current=p.id?data.batch:data.batches;
      if (p.id && current.kind!==p.kind) throw Object.assign(Error('找不到这份记录。'),{status:404});
      const prior=p.id?p.batch:p.list;
      const changed=JSON.stringify(current)!==JSON.stringify(prior);
      const completed=p.id && current.status==='ready' && prior?.progress?.action==='recheck' &&
        current.items.find(it=>it.id===p.selected && it.rechecks?.length>
          (prior.items.find(old=>old.id===it.id)?.rechecks?.length || 0));
      if (completed) {
        p.actionNotice=number(completed)+' · '+recheckSummary(completed);
        if (completed.status==='correct') p.showAll=true;
      }
      const recovering=p.readError || p.connection;
      p.readError='';p.connection='';p.readFailures=0;
      if (p.id) {
        p.batch=current;
        if (!p.pageChosen && !awaitingReport(current) && current.items?.length) {
          const first=current.items.find(it=>it.id===p.selected) || current.items.find(it=>['wrong','uncertain','suggestion'].includes(it.status)) || current.items[0];
          if (['wrong','uncertain','suggestion'].includes(first.status)) p.selected=p.highlight=first.id;
          else if (first.id===p.selected) p.showAll=true;
          p.pageNo=evidencePage(first) || sourcePages(first,current.pages.length)[0] || 1;
          p.pageChosen=true;
        }
      }
      else p.list=current;
      if (!p.id) watchRevision++;
      noteBatches(p.id?[current]:current,document.hidden?null:p.id);
      const note=p.host.querySelector('[data-connection]');
      if (note) note.textContent=p.actionNotice || '';
      if (changed || recovering) {
        p.finish?.({reveal:true});p.finish=null;
        const history=p.host.querySelector('.batch-history');
        const state=p.host.querySelector('[data-batch-progress]');
        if (!p.id && history) {
          const focused=history.contains(document.activeElement) && document.activeElement.closest('a')?.getAttribute('href');
          history.outerHTML=historyBlock(p);
          if (focused) p.host.querySelector('a[href="'+CSS.escape(focused)+'"]')?.focus({preventScroll:true});
        } else if (prior && state && busy(prior) && busy(current) && awaitingReport(prior) && awaitingReport(current) &&
          prior.title===current.title && prior.progress?.startedAt===current.progress?.startedAt &&
          prior.progress?.resumedAt===current.progress?.resumedAt) {
          const message=statusText(current);
          if (state.textContent!==message) state.textContent=message;
          const meter=p.host.querySelector('[data-page-progress]');
          if (meter && prior.pagesCompleted!==current.pagesCompleted) meter.innerHTML=pageProgress(current);
          const live=p.host.querySelector('[data-live-results]');
          if (live && JSON.stringify(prior.progress?.verifiedItems)!==JSON.stringify(current.progress?.verifiedItems)) {
            const hadFocus=live.contains(document.activeElement);
            live.innerHTML=homeworkProgress(current,Boolean(p.moreProgress));
            if(hadFocus) live.querySelector('[data-more-progress]')?.focus({preventScroll:true});
          }
        } else if (awaitingReport(prior) || awaitingReport(current) || (!p.host.querySelector('.batch-zoom[open]') && (!p.form || !prior))) show(p);
        else p.redrawOnBlur=true;
        if (completed && !p.redrawOnBlur && !p.mobilePages) focusCard(p,completed.id);
        refreshClocks(p);
        observeResult(p);
        if (p.id && !awaitingReport(current) && current.items?.some(it=>it.recordId) &&
          (!prior || JSON.stringify(prior.items)!==JSON.stringify(current.items))) void refreshBook();
      }
      if (p.id?busy(p.batch):p.list.some(b=>b.kind===p.kind && busy(b))) next=p.id ? 1500 : 2500;
      else if (p.id?p.batch?.issue==='access_hold':p.list.some(b=>b.kind===p.kind && b.issue==='access_hold')) next=30000;
    } catch(error){
      if (!shown(p) || revision!==p.revision) return;
      if (transient(error)) {
        p.readFailures=(p.readFailures || 0)+1;
        next=retryWait(backoff(p.readFailures),error.retryAfter);
        if ((p.readFailures>=2 || navigator.onLine===false) && !p.connection) {
          p.connection='正在恢复连接，连上后会自动更新进度。';
          const note=p.host.querySelector('[data-connection]') || p.host.querySelector('[data-reading]');
          if(note) note.textContent=p.connection;
        }
      } else {
        p.readError=serviceMessage(error.status);
        if (!p.form && !p.draft.busy && !p.host.querySelector('.batch-zoom[open]')) show(p);
      }
    } finally {
      p.reading=false;
      if (shown(p) && next) schedule(p,next);
    }
  }
  function schedule(p,ms) {clearTimeout(timer);timer=setTimeout(()=>void sync(p),ms);}
  function startRead(p) {if (shown(p)) schedule(p,100);}
  function focusCard(p,id) {
    const card=p.host.querySelector('[data-item="'+CSS.escape(id)+'"]');
    if (!card) return;
    card.focus({preventScroll:true});card.scrollIntoView({block:'start'});
  }
  function selectItem(p,id) {
    const it=p.batch.items.find(row=>row.id===id);
    if (!it) return;
    p.selected=p.highlight=id;p.pageChosen=true;p.sheetPurpose='';
    p.pageNo=evidencePage(it) || sourcePages(it,p.batch.pages.length)[0] || 1;
    if (p.form?.itemId!==id && !p.draft.intent) {
      closeForm(p);
      const action=it.status==='wrong' && !it.corrected?'correct':it.status==='uncertain'?'confirm':null;
      for (const kind of [action,'recheck']) {
        if (!kind || it.status==='dismissed') continue;
        const key=replyKey(p.draft.key,kind,id), saved=p.replies.get(key) || stored(key);
        if (saved?.text || saved?.photo || saved?.pictureId) {void restoreForm(p,{action:kind,itemId:id});break;}
      }
    }
    if (!['wrong','uncertain','suggestion'].includes(it.status)) p.showAll=true;
    p.mobilePages=false;
    show(p);focusCard(p,id);
  }
  function handlers(p) {
    const host=p.host;
    host.onfocusout=()=>queueMicrotask(()=>{
      if (p.redrawOnBlur && shown(p) && !p.form && !host.contains(document.activeElement)) {
        p.redrawOnBlur=false;show(p);
      }
    });
    host.oninput=ev=>{
      if(ev.target.matches('[data-title]')){p.draft.title=ev.target.value;remember(p.draft);}
      if(ev.target.matches('[data-response]') && p.form){p.form.text=ev.target.value;keepForm(p);}
    };
    host.onsubmit=ev=>{if(ev.target.matches('.batch-form')){ev.preventDefault();void respond(p);}};
    host.ondragover=ev=>{if (ev.target.closest('[data-drop]'))ev.preventDefault();};
    host.ondrop=ev=>{if (ev.target.closest('[data-drop]')){ev.preventDefault();void add(p,[...ev.dataTransfer.files]);}};
    host.onclick=async ev=>{
      const target=ev.target.closest('button,a,summary');
      if (!target || !shown(p)) return;
      if (target.closest('.batch-zoom')) return;
      const itemId=target.closest('[data-item]')?.dataset.item;
      const item=(p.batch?.items || []).find(it=>it.id===itemId);
      if (target.hasAttribute('data-pick')) pick(p);
      if (target.hasAttribute('data-camera')) await add(p,[null],-1,'camera');
      if (target.hasAttribute('data-more')) {
        const id=p.draft.photos[Number(target.dataset.index)]?.id;
        p.morePhoto=p.morePhoto===id?null:id;show(p);
      }
      if (target.hasAttribute('data-edit')) await edit(p,Number(target.dataset.index),target.dataset.edit);
      if (target.hasAttribute('data-submit')) await submit(p);
      if (target.hasAttribute('data-more-progress')) {p.moreProgress=!p.moreProgress;show(p);}
      if (target.hasAttribute('data-page')) {p.pageNo+=Number(target.dataset.page);p.pageChosen=true;p.sheetPurpose='';show(p);}
      if (target.hasAttribute('data-mobile-pages')) {p.mobilePages=!p.mobilePages;show(p);}
      if (target.hasAttribute('data-markers')) {p.hideMarks=!p.hideMarks;show(p);}
      if (target.hasAttribute('data-find')) {
        if (p.selected===itemId && !p.draft.intent) {
          closeForm(p);p.selected=p.highlight='';show(p);
        } else selectItem(p,itemId);
      }
      if (target.hasAttribute('data-jump')) {
        const first=p.batch.items.find(row=>row.status===target.dataset.jump && !row.corrected) ||
          p.batch.items.find(row=>row.status===target.dataset.jump);
        if (first) selectItem(p,first.id);
      }
      if (target.hasAttribute('data-view-sheets')) {p.viewSheets=!p.viewSheets;show(p);}
      if (target.hasAttribute('data-zoom')) zoom(p);
      if (target.hasAttribute('data-correction-photo') || target.hasAttribute('data-confirm-photo')) {
        try { zoom(p,await source(target.dataset.correctionPhoto || target.dataset.confirmPhoto),target.dataset.correctionPhoto?'订正原图':'补充的作答图'); }
        catch { p.readError='暂时无法显示这张图片。';show(p); }
      }
      if (target.hasAttribute('data-redraw')) {const node=host.querySelector('[data-sheet]');if(node)await drawPage(p,node);}
      if (target.hasAttribute('data-append')) {p.append=!p.append;show(p);if(p.append)host.querySelector('[data-pick]')?.focus();}
      if ((target.hasAttribute('data-locate') || target.hasAttribute('data-source-page')) && item) {
        p.highlight=item.id;p.pageChosen=true;p.mobilePages=true;
        p.pageNo=target.dataset.sourcePage?Number(target.dataset.sourcePage):inkPage(item);
        p.sheetPurpose=target.dataset.sourcePage?'题面原图':'作答位置';
        show(p);
        const heading=host.querySelector('.batch-viewer h2');
        heading?.focus({preventScroll:true});heading?.scrollIntoView({block:'start'});
      }
      if (target.hasAttribute('data-return-feedback') && p.highlight) selectItem(p,p.highlight);
      if (target.hasAttribute('data-mark')) selectItem(p,target.dataset.mark);
      if (target.hasAttribute('data-act') && item && !p.draft.intent) {
        p.selected=itemId;
        void restoreForm(p,{action:target.dataset.act,itemId});show(p);
        host.querySelector('.batch-form textarea,.batch-form button')?.focus();
      }
      if (target.hasAttribute('data-cancel') && !p.draft.intent) {
        const dismiss=p.form?.action==='dismiss';
        closeForm(p);
        if (dismiss) selectItem(p,itemId);
        else {show(p);focusCard(p,itemId);}
      }
      if (target.hasAttribute('data-discard') && p.form && !p.draft.intent) {
        closeForm(p,true);show(p);focusCard(p,itemId);
      }
      if (target.hasAttribute('data-response-pick') && p.form && !p.draft.intent) {
        const f=p.form;
        chooseFiles(imageAccept,false,files=>void attachReply(p,f,files[0]));
      }
      if (target.hasAttribute('data-response-camera')) await attachReply(p,p.form);
      if (target.hasAttribute('data-response-remove') && p.form && !p.draft.intent) {
        detachPhoto(p.form);p.form.error='';p.form.note='';keepForm(p);show(p);
        host.querySelector('[data-response-pick]')?.focus();
      }
      if (target.hasAttribute('data-retry') && !p.draft.intent) {
        keepIntent(p,{requestId:crypto.randomUUID(),action:'retry'});show(p);void sendPending(p);
      }
      if (target.hasAttribute('data-receipt') && p.draft.intent) {
        p.draft.paused=!p.draft.paused;
        p.draft.message=p.draft.paused?'':'正在确认提交…';
        if (p.form) p.form.note=p.draft.message;
        store(p.draft.key+'.paused',p.draft.paused);
        clearTimeout(p.retryTimer);
        show(p);
        if (!p.draft.paused) void sendPending(p);
      }
      if(target.hasAttribute('data-refresh'))void sync(p);
      if(target.matches('summary') && target.parentElement.matches('.batch-other'))p.showAll=!target.parentElement.open;
      if(target.matches('summary') && target.parentElement.matches('.batch-name'))p.draft.nameOpen=!target.parentElement.open;
    };
  }
  function close() {
    resultObserver?.disconnect();observedNode=null;
    if (page) {
      const pending=[...submissions.entries()].filter(([id,run])=>id===page.id || !page.id && !run.startedAt);
      for (const [id,run] of pending) if (page.id || location.hash!==link(page.kind,id)) run.continuous=false;
    }
    clearTimeout(timer);clearTimeout(clockTimer);
    if (page) {
      page.visit.abort();
      page.finish?.();
      page.host.querySelector('.batch-zoom')?.close();
      page.host.onfocusout=page.host.onclick=page.host.ondragover=page.host.ondrop=page.host.oninput=page.host.onsubmit=null;
      page=null;
      scheduleWatch();
    }
  }
  function viewFor(kind,id) {
    const key=link(kind,id);
    if (views.has(key)) {
      const recent=views.get(key);views.delete(key);views.set(key,recent);return recent;
    }
    if (views.size>=12) {
      for (const [path,old] of views) {
        if (old===page || old.form || old.draft.intent || old.draft.busy || old.draft.photos.length) continue;
        views.delete(path);drafts.delete(old.draft.key);break;
      }
    }
    const draft=draftFor(kind,id), form=stored(draft.key+'.form');
    const p={host:null,kind,id,draft,revision:0,batch:null,list:null,pageNo:1,highlight:'',replies:new Map(),
      selected:form?.itemId,append:Boolean(id && draft.photos.length)};
    views.set(key,p);
    p.ready=Promise.all([draft.ready,form && restoreForm(p,form)]).then(()=>{
      p.restored=true;
      if (shown(p)) show(p);
      if (draft.intent) void sendPending(p);
    });
    return p;
  }
  function open(host,kind,id) {
    if (page?.host===host && page.kind===kind && page.id===id) { void sync(page);return; }
    close();
    const p=viewFor(kind,id);
    page=p;p.host=host;p.visit=new AbortController();handlers(p);show(p);
    if (p.restored && p.draft.intent) void sendPending(p);
    void sync(p);
  }
  function resume() {
    if (!active()) return;
    if (document.hidden) {
      for (const run of submissions.values()) run.continuous=false;
      resultObserver?.disconnect();observedNode=null;
      clearTimeout(watchTimer);watchTimer=null;
      return;
    }
    noteBatches([]);
    void feedback?.flush();
    if (page) observeResult(page);
    try {
      // Recover an acknowledged user submission even if a reload lands elsewhere in the notebook.
      for (let i=0;i<sessionStorage.length;i++) {
        const key=sessionStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const match=/^(exam|homework)\.([a-f0-9-]*)\.intent$/.exec(key.slice(prefix.length));
        if (match) viewFor(match[1],match[2]);
      }
    } catch {}
    for (const p of views.values()) if (p.restored && p.draft.intent) void sendPending(p);
    if (page) {refreshClocks(page);void sync(page);}
  }
  window.addEventListener('huihui-preview-before-refresh',event=>{
    if (active() && [...views.values()].some(p=>p.draft.busy || p.draft.intent || p.form?.working || p.form?.text || p.form?.photo)) event.preventDefault();
  });
  document.addEventListener('visibilitychange',resume);
  window.matchMedia('(max-width:760px)').addEventListener('change',()=>{
    if (!page || !shown(page)) return;
    const viewer=page.host.querySelector('[data-sheet]');
    if (viewer?.getClientRects().length && !viewer.querySelector('img')) void drawPage(page,viewer);
  });
  window.addEventListener('online',resume);
  return {open,close,resume};
}
