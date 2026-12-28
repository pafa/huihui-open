// Batch transcriptions can help with searching. Only the uploaded pages are authoritative.
import {fetchPrivate, tabHasUser, tabUserCycle} from './session-data.js';

export function sourcePages(source, max=12) {
  const valid=n=>Number.isInteger(n) && n>=1 && n<=max;
  return [...new Set([source?.page,...(Array.isArray(source?.sourcePages)?source.sourcePages:[])].filter(valid))];
}

export function transcriptionLabel(source) {
  if (source?.transcriptionStatus==='image_only') return '识别说明';
  return Array.isArray(source?.sourcePages) && source.sourcePages.length ? '题面转录' : '历史识别文字（可能为摘要）';
}

export function sourceName(source) {
  const title=source.title || (source.kind==='homework'?'作业':'考卷');
  const n=source.number;
  return title+(n?' · '+(/^\d+$/.test(n)?'第 '+n+' 题':n):'');
}

export function evidencePage(item) {
  if (!item || (!item.studentAnswer?.trim() && item.box?.length!==4)) return null;
  return item.inkPage || item.page;
}

export function sourceChoices(record,batch) {
  const source=record.batchSource;
  const item=batch?.items?.find(it=>it.id===source.itemId);
  const pages=sourcePages({...source,...item,sourcePages:item?.sourcePages || source.sourcePages});
  const ink=evidencePage(item);
  const original=batch?.pages;
  // Known source ID is independently usable, including when the parent request is offline.
  const choices=[];
  if (Array.isArray(original) && original.length) {
    for (const page of [...pages,...original.map((_,i)=>i+1).filter(n=>!pages.includes(n))]) {
      const id=page===source.page && source.pictureId ? source.pictureId : original[page-1]?.pictureId;
      if (!id) continue;
      const role=pages.includes(page)?(page===ink?'题面与作答':'题面'):page===ink?'作答':'原卷';
      choices.push({id,label:role+' · 第 '+page+' 页'});
    }
  } else if (source.pictureId) {
    choices.push({id:source.pictureId,label:'题干原图'+(source.page?' · 第 '+source.page+' 页':'')});
  }
  for(const id of [...new Set([item?.confirmationPictureId,...(record.imageIds || []),record.imageId].filter(Boolean))]) {
    if (choices.some(page=>page.id===id)) continue;
    choices.push({id,label:id===item?.confirmationPictureId?'补充的作答图':'随题保存的图片 '+(choices.filter(page=>page.label.startsWith('随题')).length+1)});
  }
  return choices;
}

export function sourceViewer(userId,readImage) {
  const cycle=tabUserCycle(userId);
  const current=()=>tabHasUser(userId) && tabUserCycle(userId)===cycle;
  const recent=new Map();
  function batchFor(id) {
    if (!id || !current()) return Promise.reject(new Error());
    const cached=recent.get(id);
    if (cached && Date.now()-cached.time<30000) return cached.request;
    if (recent.size>=6) recent.delete(recent.keys().next().value);
    const request=fetchPrivate('/api/batches/'+encodeURIComponent(id),{
      cache:'no-store', credentials:'same-origin', headers:{'X-Notebook-User':userId},signal:AbortSignal.timeout(15000)
    }).then(async response=>{
      if (!response.ok) throw Error();
      const data=await response.json();
      if (!current() || data.batch?.id!==id) throw Error();
      return data.batch;
    }).catch(error=>{if(recent.get(id)?.request===request)recent.delete(id);throw error;});
    recent.set(id,{time:Date.now(),request});
    return request;
  }
  return function mount(host,record) {
    if (!host || !current()) return;
    let chosen, generation=0, interacted=false;
    host.innerHTML='<div class="source-tools"><label><span>查看原图</span><select aria-label="选择题面、作答或其他原卷页"></select></label><button class="study-quiet" type="button" data-source-zoom disabled>放大</button></div>'+
      '<p class="study-caption" data-source-note role="status"></p><div class="source-figure"></div>';
    const select=host.querySelector('select'), zoom=host.querySelector('[data-source-zoom]'), note=host.querySelector('[data-source-note]'), figure=host.querySelector('.source-figure');
    const live=()=>host.isConnected && current();
    function notify(message, handler) {
      if(!live()) return;
      note.textContent=message;
      if (!handler) return;
      const retry=document.createElement('button');
      retry.type='button';retry.className='study-quiet';retry.textContent='重新读取';retry.onclick=handler;note.append(retry);
    }
    async function display() {
      const id=select.value, ticket=++generation;
      if(!id || !live()) return;
      chosen=id;zoom.disabled=true;
      const label=select.selectedOptions[0]?.textContent || '原图';
      figure.textContent='正在读取图片…';
      try {
        const url=await readImage(id);
        if (generation!==ticket || !live()) return;
        if(!url) throw Error();
        const image=document.createElement('img');image.alt=label;image.src=url;
        figure.replaceChildren(image);zoom.disabled=false;
        zoom.onclick=()=>{
          const modal=document.createElement('dialog');
          modal.className='source-zoom';modal.setAttribute('aria-label',image.alt);
          modal.innerHTML='<div class="source-zoom-tools"><button type="button" class="study-quiet" aria-pressed="false">原始尺寸</button><button type="button" class="study-quiet" data-close>关闭原图</button></div><div class="source-scroll"></div>';
          const full=image.cloneNode();
          const resize=modal.querySelector('[aria-pressed]');
          resize.onclick=()=>resize.setAttribute('aria-pressed',String(modal.classList.toggle('is-full')));
          full.onclick=()=>resize.click();
          modal.querySelector('.source-scroll').append(full);modal.querySelector('[data-close]').onclick=()=>modal.close();
          modal.addEventListener('close',()=>modal.remove(),{once:true});host.append(modal);modal.showModal();
        };
      } catch {
        if (generation!==ticket || !live()) return;
        figure.textContent='暂时无法读取这张图片。';
        const retry=document.createElement('button');retry.className='study-quiet';retry.type='button';retry.textContent='重试';retry.onclick=display;figure.append(retry);
      }
    }
    function options(choices) {
      const selected=interacted && choices.some(x=>x.id===chosen)?chosen:choices[0]?.id;
      select.replaceChildren(...choices.map(x=>new Option(x.label,x.id)));
      select.disabled=!choices.length;
      if (!selected) return;
      select.value=selected;
      if(chosen!==selected) void display();
      else if (figure.firstChild?.tagName==='IMG') figure.firstChild.alt=select.selectedOptions[0].textContent;
    }
    select.onchange=()=>{interacted=true;void display();};
    async function fill() {
      try {
        const batch=await batchFor(record.batchSource.id);
        if (!live()) return;
        const choices=sourceChoices(record,batch);options(choices);
        notify(choices.length?'':'未找到留存的原图。');
      } catch {notify('原卷页码暂时无法读取。',fill);}
    }
    // Historical imageIds alone do not establish which image holds the question.
    if (record.batchSource.pictureId) options(sourceChoices(record,null));
    else {select.disabled=true;figure.textContent='正在定位题干原页…';}
    void fill().then(()=>{
      if (!live() || select.options.length) return;
      const saved=sourceChoices(record,null);
      if (saved.length) options(saved);
      else figure.textContent='暂无可显示的图片。';
    });
  };
}
