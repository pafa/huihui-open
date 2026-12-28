import {fetchPrivate} from "./session-data.js";

const clock = seconds => [Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,"0")).join(":");
const stopTracks = stream => stream?.getTracks().forEach(track=>track.stop());
const spokenNumber = text => {
  if (/^\d+$/.test(text)) return Number(text);
  const digit = s => "零一二三四五六七八九".indexOf(s);
  const [tens,ones] = text.split("十");
  return ones === undefined ? digit(tens) : (tens ? digit(tens) : 1)*10 + digit(ones);
};

// Only resolve an existing screen target. Never treat model text as HTML or a selector.
export function cue(text, targets) {
  const match = [...text.matchAll(/第\s*([一二三四五六七八九十零\d]{1,3})\s*(?:个)?\s*(段|步|式|公式)/gu)].at(-1);
  if (!match) {
    // Only follow a quoted phrase when a single paragraph contains it.
    const quote=text.match(/[\u3400-\u9fff]{5,}/gu)?.at(-1);
    if (!quote) return;
    const hits=targets.filter(t=>t.key.startsWith("段") && t.text?.includes(quote.slice(-5)));
    return hits.length===1 ? hits[0] : undefined;
  }
  const n = spokenNumber(match[1]);
  if (match[2]==="步") {
    const heading = targets.find(t=>t.step===n);
    if (heading) return heading;
  }
  return targets.find(t=>t.key===(match[2].includes("式")?"式":"段")+n);
}

export function screenIndex(detail, read) {
  const targets = [];
  let line=0, formula=0;
  for (const block of detail.querySelectorAll(".answer-panel .study-prose:not(details *)")) {
    const parts = block.querySelectorAll("p, li, td, th, h2, h3, h4, .choice-row, :scope > .math-source");
    for (const node of parts.length ? parts : [block]) {
      if (node.querySelector("p, li, td, th")) continue;
      const text = read(node);
      if (!text) continue;
      const step = /^第\s*([一二三四五六七八九十零\d]{1,3})\s*步/u.exec(text);
      targets.push({node,text,key:"段"+(++line),step:step?spokenNumber(step[1]):undefined});
      for (const math of node.matches(".math-source")?[node]:node.querySelectorAll(".math-source")) {
        targets.push({node:math,text:math.dataset.tex||read(math),key:"式"+(++formula)});
      }
    }
  }
  return targets;
}

export function insertSpeech(value, text, start, end, limit) {
  const next = value.slice(0,start)+text+value.slice(end);
  return next.length<=limit ? next : null;
}

function encode(blob) {
  return new Promise((resolve,reject)=>{
    const reader = new FileReader();
    reader.onload = ()=>resolve(reader.result.split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function waitForIce(peer, signal) {
  if (peer.iceGatheringState==="complete") return Promise.resolve();
  return new Promise((resolve,reject)=>{
    const done = () => {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange",change);
      signal.removeEventListener("abort",done);
      signal.aborted ? reject(signal.reason) : resolve();
    };
    const timer = setTimeout(done,7000);
    const change = () => { if (peer.iceGatheringState==="complete") done(); };
    peer.addEventListener("icegatheringstatechange",change);
    signal.addEventListener("abort",done);
  });
}

export function initVoice({userId,detail,record,selected,stepText,isCurrent,saveNotes}) {
  let active, dictationAccepted=false;
  const home = document.getElementById("composer");
  const field = s => s.home ? home.querySelector("#question") : detail.querySelector("#study-follow");
  const enabled = () => isCurrent() && document.body.classList.contains("voice-enabled");
  const alive = s => active===s && enabled() && !s.abort.signal.aborted &&
    (s.home || (s.call ? record()?.id===s.id : field(s)?.dataset.draft===s.key));

  function clearHighlight() {
    detail.querySelectorAll(".voice-current").forEach(el=>el.classList.remove("voice-current"));
  }

  function close(focus=false) {
    const s = active;
    if (!s) return;
    active=null;
    s.abort.abort();
    clearInterval(s.watch);
    clearInterval(s.timer);
    clearInterval(s.sessionCheck);
    clearTimeout(s.offline);
    clearTimeout(s.startup);
    clearTimeout(s.highlight);
    if (s.recorder?.state==="recording") s.recorder.stop();
    stopTracks(s.stream);
    s.channel?.close();
    s.peer?.close();
    if (s.player) { s.player.pause(); s.player.srcObject=null; }
    s.panel.remove();
    clearHighlight();
    detail.classList.remove("voice-talking");
    if (focus===true) (s.call?detail.querySelector("[data-call]"):field(s)?.form.querySelector("[data-dictate]"))?.focus({preventScroll:true});
  }

  function remount() {
    const s=active;
    if (!s) return;
    if (!alive(s)) return close();
    const host = s.home ? home.querySelector(".composer-foot").parentElement : detail.querySelector(".follow-dock");
    if (!host) return close();
    if (!s.panel.isConnected) host.append(s.panel);
    if (s.call && s.targets) {
      s.targets=screenIndex(detail,stepText);
      const target=s.targets.find(t=>t.key===s.current && t.text===s.currentText);
      target?.node.classList.add("voice-current");
    }
  }

  function show(s,message,actions=[],caption="") {
    const status=document.createElement("div");
    status.className="voice-status";
    s.status=document.createElement("span");
    s.status.setAttribute("role","status");
    s.status.textContent=message;
    s.time=document.createElement("time");
    s.time.setAttribute("aria-live","off");
    status.append(s.status,s.time);
    const bar=document.createElement("div");
    bar.className="voice-tools";
    s.caption=document.createElement("div");
    s.caption.className="voice-caption";
    s.caption.textContent=caption;
    s.panel.replaceChildren(status,s.caption,bar);
    for (const [title,run,kind] of actions) {
      const button=document.createElement("button");
      button.type="button";
      button.textContent=title;
      button.className=kind||"";
      button.onclick=()=>{ if (alive(s)) run(button); };
      bar.append(button);
    }
    remount();
    bar.firstElementChild?.focus({preventScroll:true});
  }

  function create(call, onHome) {
    close();
    const s = active = {call,home:onHome,id:record()?.id,abort:new AbortController(),
      panel:document.createElement("section"),turns:[],checked:new Set()};
    s.watch=setInterval(()=>{ if (!alive(s)) close(); },1000);
    const input=field(s);
    s.key=input?.dataset.draft;
    s.value=input?.value;
    s.start=input?.selectionStart;
    s.end=input?.selectionEnd;
    s.panel.className="voice-panel";
    s.panel.setAttribute("aria-label",call?"和会会通话":"语音输入");
    return s;
  }

  function fail(s, message) {
    if (!alive(s)) return;
    const retry=create(s.call,s.home);
    show(retry,message,[["关闭",()=>close(true)],["重试",()=>start(s.call,s.home),"primary"]]);
  }

  async function request(s,action,body) {
    const ctrl=new AbortController();
    const abort=()=>ctrl.abort();
    s.abort.signal.addEventListener("abort",abort,{once:true});
    const timer=setTimeout(abort,action==="check"?80000:35000);
    try {
      const response=await fetchPrivate("/api/voice/"+action,{
        method:"POST",headers:{"Content-Type":"application/json","X-Notebook-User":userId},
        body:JSON.stringify(body),signal:ctrl.signal
      });
      const result=await response.json();
      if (!response.ok) throw Object.assign(new Error(),{notice:result.error});
      return result;
    } finally {
      clearTimeout(timer);
      s.abort.signal.removeEventListener("abort",abort);
    }
  }

  async function transcribe(s, blob) {
    if (!alive(s)) return;
    show(s,"正在转成文字…",[["取消",()=>close(true)]]);
    try {
      const audio=await encode(blob);
      if (!alive(s)) return;
      const {text}=await request(s,"dictate",{format:s.format,audio});
      if (!alive(s)) return;
      if (!text?.trim()) return fail(s,"没有听清，请靠近麦克风再说一次。");
      const input=field(s);
      const same=input.value===s.value;
      const start=same?s.start:input.value.length;
      const end=same?s.end:start;
      const next=insertSpeech(input.value,text,start,end,input.maxLength);
      if (next===null) {
        show(s,"超出字数限制，原稿已保留。",[["关闭",()=>close(true)]]);
        const copy=document.createElement("textarea");
        copy.value=text;
        copy.readOnly=true;
        copy.setAttribute("aria-label","可复制的转写文字");
        s.caption.append(copy);
        return;
      }
      close();
      input.value=next;
      input.setSelectionRange(start+text.length,start+text.length);
      input.dispatchEvent(new Event("input",{bubbles:true}));
      input.focus({preventScroll:true});
    } catch (error) {
      if (!alive(s)) return;
      show(s,error.notice||"转写未完成，草稿已保留。",[["丢弃录音",()=>close(true)],["重新转写",()=>transcribe(s,blob),"primary"]]);
    }
  }

  function recordSpeech(s) {
    const mime=["audio/webm;codecs=opus","audio/mp4","audio/ogg;codecs=opus"].find(m=>MediaRecorder.isTypeSupported(m));
    if (!mime) return fail(s,"浏览器不支持录音，请使用系统听写。");
    s.format=mime.split(/[;/]/)[1];
    const recorder=s.recorder=new MediaRecorder(s.stream,{mimeType:mime,audioBitsPerSecond:64000});
    const chunks=[];
    recorder.ondataavailable=e=>{ if(e.data.size) chunks.push(e.data); };
    recorder.onerror=()=>fail(s,"录音中断，请重新录制。");
    recorder.onstop=()=>{
      if (!alive(s)) return;
      clearInterval(s.timer);
      stopTracks(s.stream);
      const blob=new Blob(chunks,{type:mime});
      if (blob.size<64 || blob.size>2000000) return fail(s,"录音过短或过大，请分段重试。");
      void transcribe(s,blob);
    };
    const finish=()=>{ if(recorder.state==="recording") recorder.stop(); };
    recorder.start();
    const began=Date.now();
    show(s,"正在听",[["取消",()=>close(true)],["完成转写",finish,"primary"]],"最多 60 秒，转写后可修改再发送。");
    s.time.textContent=clock(0);
    s.timer=setInterval(()=>{
      const elapsed=Math.floor((Date.now()-began)/1000);
      s.time.textContent=clock(elapsed);
      if (elapsed>=60) finish();
    },250);
  }

  function send(s,type,content,id=null) {
    if (!alive(s)||s.channel?.readyState!=="open") return;
    s.channel.send(JSON.stringify({type:"session."+type+".append",event_id:crypto.randomUUID(),delegation_id:id,content}));
  }

  function point(s,target,scroll=true) {
    clearHighlight();
    s.current=target?.key;
    s.currentText=target?.text;
    if (!target) return;
    target.node.classList.add("voice-current");
    const box=target.node.getBoundingClientRect();
    if (scroll && (box.top<75 || box.bottom>s.panel.getBoundingClientRect().top-8)) {
      target.node.scrollIntoView({block:"center",inline:"nearest"});
    }
  }

  const dialogue = s => s.turns.map(t=>t.who+"："+t.text).join("\n").slice(-7600);
  async function check(s,id) {
    if (!id || s.checked.has(id)) return;
    s.checked.add(id);
    const seq=++s.sequence;
    const context=[s.currentText?.slice(0,300),dialogue(s)].filter(Boolean).join("\n");
    s.status.textContent="正在核对原题…";
    try {
      const result=await request(s,"check",{id:s.id,dialogue:context||"核对原题"});
      if (alive(s) && s.sequence===seq) send(s,"commentary",result.text.slice(0,150),id);
    } catch {
      if (alive(s) && s.sequence===seq) send(s,"commentary","本次核对未完成，请提醒学生稍后用文字追问。",id);
    } finally {
      if (alive(s) && s.sequence===seq) s.status.textContent="通话中";
    }
  }

  function transcript(s,e) {
    if (!e.delta) return;
    const input=e.type==="session.input_transcript.delta";
    const who=input?"你":"会会";
    if (!input && e.start_ms<s.cutoff) return;
    let part=s.turns.at(-1);
    if (part?.who!==who || e.start_ms-part.end>1500) {
      part={who,text:""};
      s.turns.push(part);
    }
    part.end=e.end_ms;
    part.text+=e.delta;
    s.caption.textContent=who+"　"+part.text.slice(-42);
    if (input) {
      s.heard=true;
      s.cutoff=e.end_ms;
      clearTimeout(s.highlight);
      if (part.text===e.delta) {
        point(s,null);
        if (s.status.textContent==="正在核对原题…") {
          s.sequence++;
          s.status.textContent="通话中";
        }
      }
      const target=cue(part.text.slice(-100),s.targets);
      if (target && target.key!==s.current) point(s,target);
    } else {
      const target=cue(part.text.slice(-100),s.targets);
      if (!target || target.key===s.current) return;
      clearTimeout(s.highlight);
      // Transcript times are approximate. Account for buffered audio and cancel on interruption.
      const delay=Math.max(0,Math.min(1500,e.start_ms-(performance.now()-s.began)));
      s.highlight=setTimeout(()=>{
        if(alive(s)) point(s,s.targets.find(t=>t.key===target.key && t.text===target.text));
      },delay);
    }
  }

  async function notes(s) {
    show(s,"正在整理通话要点…",[["取消",()=>close(true)]]);
    try {
      const {text}=await request(s,"notes",{id:s.id,dialogue:s.dialogue});
      if (!alive(s)) return;
      if (!text || text==="NONE") return show(s,"没有需要保存的内容。",[["知道了",()=>close(true)]]);
      if (!saveNotes(s.id,text)) throw new Error();
      close();
    } catch {
      if (alive(s)) show(s,"要点未保存，离开本题后将丢弃。",[["放弃",()=>close(true)],["重试",()=>notes(s),"primary"]]);
    }
  }

  function end(s,reason="通话结束") {
    if (!alive(s)) return;
    if (!s.heard && !s.started) return fail(s,reason);
    const next=create(true,false);
    next.dialogue=dialogue(s);
    const actions=[["关闭",()=>close(true)]];
    if (reason!=="通话结束") actions.push(["重新接通",()=>start(true,false,next.dialogue)]);
    if (s.heard) actions.push(["保存要点",()=>notes(next),"primary"]);
    show(next,reason,actions,s.heard?"可将通话要点保存到本题，关闭后不保留本次转写。":"");
  }

  function started(s) {
    if (s.started) return;
    clearTimeout(s.startup);
    s.started=true;
    s.began=performance.now();
    s.last=Date.now();
    s.sequence=0;
    s.sessionCheck=setInterval(()=>window.dispatchEvent(new Event("shiti-check-session")),30000);
    s.cutoff=0;
    const toggle=button=>{
      const mic=s.stream.getAudioTracks()[0];
      mic.enabled=!mic.enabled;
      button.textContent=mic.enabled?"静音":"取消静音";
      button.setAttribute("aria-pressed",String(!mic.enabled));
    };
    show(s,"通话中",[["静音",toggle],["挂断",()=>end(s),"hang"]],"可以直接说话，也可以点解答中的段落或公式。");
    const play=document.createElement("button");
    play.type="button";
    play.textContent="播放声音";
    play.hidden=!s.blocked;
    play.onclick=()=>s.player.play().then(()=>{play.hidden=true;}).catch(()=>{s.status.textContent="请允许播放声音";});
    s.play=play;
    if (s.targets.length) {
      const picker=document.createElement("select");
      picker.className="voice-picker";
      picker.setAttribute("aria-label","选择要讲解的段落或公式");
      picker.add(new Option("选一处讲",""));
      for (const target of s.targets) {
        picker.add(new Option(target.key+" · "+target.text.slice(0,36),target.key));
      }
      picker.onchange=()=>{
        const target=s.targets.find(t=>t.key===picker.value);
        if (alive(s) && target) explain(s,target,true);
        picker.value="";
      };
      s.panel.querySelector(".voice-tools").prepend(picker);
    }
    s.panel.querySelector(".voice-tools").prepend(play);
    s.time.textContent=clock(0);
    s.timer=setInterval(()=>{
      const seconds=Math.floor((performance.now()-s.began)/1000);
      s.time.textContent=clock(seconds);
      if (seconds>=1200 || Date.now()-s.last>=90000) end(s,seconds>=1200?"已到 20 分钟上限":"长时间无对话，已挂断");
      else if (seconds>=1170 || Date.now()-s.last>=75000) s.status.textContent="即将自动挂断";
    },500);
  }

  async function connect(s) {
    s.targets=screenIndex(detail,stepText);
    const question=selected();
    const history=record().events.filter(t=>t.mode==="followup"&&!t.relatedPractice&&t.reply).slice(-3)
      .map(t=>[t.message,t.reply.answer].join(" ").slice(0,280)).join("\n");
    const screen=[s.heard?"上一通话："+dialogue(s).slice(-520):"",question?"从这里开始："+question.slice(0,320):"",history?"近期追问："+history:"",
      ...s.targets.map(t=>t.key+" "+t.text.slice(0,350))].join("\n").trim().slice(0,4100);
    if (!screen) return fail(s,"解答还未显示，请稍后再试。");
    show(s,"正在接通会会…",[["取消",()=>close(true)]]);
    s.startup=setTimeout(()=>fail(s,"连接超时，请检查网络。"),45000);
    const peer=s.peer=new RTCPeerConnection();
    const player=s.player=new Audio();
    player.autoplay=true;
    peer.ontrack=({track})=>{
      if (!alive(s)) return;
      player.srcObject=new MediaStream([track]);
      player.play().catch(()=>{s.blocked=true;if(s.play)s.play.hidden=false;});
    };
    peer.onconnectionstatechange=()=>{
      if (!alive(s)) return;
      clearTimeout(s.offline);
      if (peer.connectionState==="failed") end(s,"网络连接失败");
      else if (peer.connectionState==="disconnected") {
        s.status.textContent="连接中断，正在恢复…";
        s.offline=setTimeout(()=>end(s,"通话已断开"),8000);
      } else if (s.started && peer.connectionState==="connected") s.status.textContent="通话中";
    };
    peer.addTrack(s.stream.getAudioTracks()[0],s.stream);
    const channel=s.channel=peer.createDataChannel("oai-events");
    channel.onclose=()=>end(s,"通话已断开");
    channel.onmessage=event=>{
      if (!alive(s)) return;
      let e;
      try { e=JSON.parse(event.data); } catch { return; }
      if (e.type==="session.started") started(s);
      else if (e.type==="session.closed" || e.type==="error") end(s,"通话已中断");
      else if (s.started && e.type==="session.delegation.created") void check(s,e.delegation?.id);
      else if (s.started && ["session.input_transcript.delta","session.output_transcript.delta"].includes(e.type)) {
        s.last=Date.now();
        if (s.status.textContent==="即将自动挂断") s.status.textContent="通话中";
        transcript(s,e);
      }
    };
    await peer.setLocalDescription(await peer.createOffer());
    if (!alive(s)) return;
    await waitForIce(peer,s.abort.signal);
    if (!alive(s)) return;
    const result=await request(s,"call",{id:s.id,screen,sdp:peer.localDescription.sdp});
    if (alive(s)) await peer.setRemoteDescription({type:"answer",sdp:result.sdp});
  }

  async function start(call,onHome,prior="") {
    if (!enabled()) return close();
    const s=create(call,onHome);
    if (prior) { s.turns.push({who:"此前",text:prior});s.heard=true; }
    if (!navigator.mediaDevices?.getUserMedia || !(call?window.RTCPeerConnection:window.MediaRecorder)) {
      return fail(s,"当前浏览器无法使用语音，请改用 HTTPS 或系统听写。");
    }
    show(s,"请允许使用麦克风",[["取消",()=>close(true)]]);
    try {
      const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true},video:false});
      if (!alive(s)) return stopTracks(stream);
      s.stream=stream;
      stream.getAudioTracks()[0].onended=()=>call?end(s,"麦克风已断开"):fail(s,"录音已中断。");
      if (call) {
        detail.classList.add("voice-talking");
        await connect(s);
      } else { dictationAccepted=true;recordSpeech(s); }
    } catch (error) {
      const message=error.name==="NotAllowedError"?"麦克风权限被拒绝，请在浏览器的网站设置中允许麦克风。":
        error.name==="NotFoundError"?"没有找到麦克风。":error.notice||"语音连接失败，请检查设备和网络。";
      fail(s,message);
    }
  }

  function explain(s,target,scroll) {
    s.sequence++;
    s.status.textContent="通话中";
    clearTimeout(s.highlight);
    point(s,target,scroll);
    send(s,"commentary","学生点选了"+target.key+"，请从这里简短解释："+target.text.slice(0,120));
  }

  document.addEventListener("click",event=>{
    const button=event.target.closest("button");
    if (button?.disabled || !enabled()) return;
    if (button?.matches("[data-dictate],[data-call]")) {
      if(active) return active.panel.querySelector("button:not([hidden])")?.focus();
      const call=button.hasAttribute("data-call");
      const onHome=home.contains(button);
      if (!call && dictationAccepted) return void start(false,onHome);
      const s=create(call,onHome);
      show(s,call?"和会会通话":"语音输入",[["取消",()=>close(true)],
        [call?"接通":"开始录音",()=>start(call,onHome),"primary"]],
        call?"AI 老师会结合本题讲解，你随时可以打断。语音和本题材料交由 OpenAI 处理，会会不保存录音。切到后台会挂断，单次最多 20 分钟。":
        "录音交由 OpenAI 转成文字，会会不保存录音。核对后再发送。");
      return;
    }
    const s=active;
    if (!s) return;
    if (button?.matches("#logout,[data-confirm-removal],[data-switch-mode]")) return close();
    if (!s.started || !detail.contains(event.target) || !window.getSelection()?.isCollapsed) return;
    const target=s.targets.find(t=>t.key.startsWith("式") && t.node.contains(event.target))||
      s.targets.find(t=>t.node.contains(event.target));
    if (target && (!button || button.hasAttribute("data-step-of"))) {
      event.stopPropagation();
      explain(s,target,false);
    }
  },true);
  document.addEventListener("submit",e=>{
    if (active && (e.target===home||detail.contains(e.target))) {e.preventDefault();e.stopPropagation();}
  },true);
  document.addEventListener("keydown",e=>{
    if (active && e.key==="Escape" && !document.querySelector("dialog[open],.thread-more[open]") && !e.target.matches("select")) {
      if (active.started) end(active);
      else close(true);
    }
  });
  document.addEventListener("visibilitychange",()=>{
    if (!document.hidden) return;
    if (active?.started) end(active,"页面已隐藏，通话已挂断");
    else if (!active?.dialogue) close();
  });
  window.addEventListener("pagehide",()=>close());
  window.addEventListener("huihui-session-locked",()=>close());
  window.addEventListener("huihui-preview-before-refresh",e=>{if(active)e.preventDefault();});

  return {close,remount};
}
