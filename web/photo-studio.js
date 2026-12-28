import { loadStylesheet } from './loading.js';
import { imageType, photoSourceURL, SOURCE_LIMIT } from './pictures.js';
import { rectifiedCanvas, suggestQuad, validQuad } from './photo-geometry.js';

const edits = new WeakMap();
const compatibleOriginals = new WeakMap();
const cornerNames = ['左上角', '右上角', '右下角', '左下角'];
const fullPage = () => [{x:0,y:0}, {x:1,y:0}, {x:1,y:1}, {x:0,y:1}];
const clockwise = ({x, y}) => ({x:1 - y, y:x});
const clamp = value => Math.max(0, Math.min(1, value));
let dismissStudio;

export function originalPhoto(file) {
  return edits.get(file)?.source || file;
}

export function editPhoto(file, {mode = 'question', signal} = {}) {
  return openStudio(file, mode, signal, false);
}

export function takePhoto({mode = 'question', signal} = {}) {
  return openStudio(null, mode, signal, true);
}

function openStudio(file, mode, signal, camera) {
  if (signal?.aborted) return Promise.resolve(null);
  if (!camera && !(file instanceof Blob)) return Promise.reject(new Error('请选择一张非空的图片。'));
  dismissStudio?.();
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'photo-studio';
    dialog.setAttribute('aria-labelledby', 'photo-studio-title');
    dialog.innerHTML = `
      <header class="ps-header"><h2 id="photo-studio-title" tabindex="-1"></h2><button type="button" class="ps-close">取消</button></header>
      <div class="ps-stage"><div class="ps-bounds"><div class="ps-frame"></div><span class="ps-empty" aria-hidden="true"></span></div></div>
      <div class="ps-footer"><p role="status" class="ps-hint"></p><div class="ps-tools"></div></div>`;
    const find = selector => dialog.querySelector(selector);
    const lifetime = new AbortController();
    const options = {signal:lifetime.signal};
    let phase;
    function finish(result = null, error) {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      phase?.abort();
      if (dialog.open) dialog.close();
      dialog.remove();
      dismissStudio = undefined;
      if (error) reject(error);
      else resolve(result);
    }
    const close = () => finish();
    dismissStudio = close;
    signal?.addEventListener('abort', close, options);
    for (const event of ['popstate', 'hashchange', 'pagehide']) window.addEventListener(event, close, options);
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); }, options);
    dialog.addEventListener('close', close, options);
    find('.ps-close').addEventListener('click', close, options);
    function start(nextFile, point) {
      if (lifetime.signal.aborted) return;
      phase?.abort();
      phase = new AbortController();
      const editing = Boolean(nextFile);
      const view = {
        mode, signal:phase.signal, title:find('h2'), bounds:find('.ps-bounds'),
        frame:find('.ps-frame'), empty:find('.ps-empty'), tools:find('.ps-tools'), hint:find('.ps-hint'),
        finish, edit:start, retake:camera ? () => start(null) : null
      };
      view.title.textContent = editing ? (mode === 'page' ? '调整整页' : '调整题图') : (mode === 'page' ? '拍摄整页' : '拍摄题目');
      view.title.focus({preventScroll:true});
      view.frame.replaceChildren();
      view.frame.removeAttribute('style');
      view.frame.hidden = true;
      view.empty.textContent = editing ? '正在读取照片…' : '相机预览';
      view.tools.replaceChildren();
      const show = editing ? showEditor(view, nextFile, point) : showCamera(view);
      show.catch(error => {
        if (view.signal.aborted) return;
        if (!camera) return finish(null, error);
        view.empty.textContent = '无法打开这张照片';
        view.hint.textContent = error.message || '图片读取失败，请重新拍摄或选图。';
      });
    }
    loadStylesheet(new URL('./photo-studio.css', import.meta.url)).then(() => {
      if (lifetime.signal.aborted) return;
      document.body.append(dialog);
      dialog.showModal();
      start(file);
    }).catch(error => finish(null, error));
  });
}

function tool(view, label, action, primary = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = primary ? 'ps-primary' : 'ps-tool';
  button.textContent = label;
  button.addEventListener('click', action, {signal:view.signal});
  view.tools.append(button);
  return button;
}

function clearCanvas(canvas) {
  if (canvas) canvas.width = canvas.height = 0;
}

function fitFrame(view, dimensions) {
  const fit = () => {
    const [width, height] = dimensions();
    if (!width || !height) return;
    const scale = Math.min(view.bounds.clientWidth / width, view.bounds.clientHeight / height);
    view.frame.style.width = Math.max(1, Math.floor(width * scale)) + 'px';
    view.frame.style.height = Math.max(1, Math.floor(height * scale)) + 'px';
    view.frame.hidden = false;
  };
  const observer = new ResizeObserver(fit);
  observer.observe(view.bounds);
  view.signal.addEventListener('abort', () => observer.disconnect(), {once:true});
  fit();
  return fit;
}

function outline(view) {
  const ns = 'http://www.w3.org/2000/svg';
  const overlay = document.createElementNS(ns, 'svg');
  overlay.classList.add('ps-outline');
  overlay.setAttribute('viewBox', '0 0 1000 1000');
  overlay.setAttribute('preserveAspectRatio', 'none');
  overlay.setAttribute('aria-hidden', 'true');
  const mask = document.createElementNS(ns, 'path');
  mask.setAttribute('fill-rule', 'evenodd');
  const edge = document.createElementNS(ns, 'polygon');
  edge.setAttribute('vector-effect', 'non-scaling-stroke');
  overlay.append(mask, edge);
  view.frame.append(overlay);
  return (quad, guide = false) => {
    const coords = quad.map(({x, y}) => [x * 1000, y * 1000].join(',')).join(' ');
    mask.setAttribute('d', 'M0,0H1000V1000H0Z M' + coords + 'Z');
    edge.setAttribute('points', coords);
    overlay.classList.toggle('ps-guide', guide);
  };
}

function pagePoint(frame, event) {
  const {left, top, width, height} = frame.getBoundingClientRect();
  return {x:clamp((event.clientX - left) / width), y:clamp((event.clientY - top) / height)};
}

function analysisData(sample, source, width, height, longEdge) {
  const scale = Math.min(1, longEdge / Math.max(width, height));
  const w = Math.max(1, Math.round(scale * width)), h = Math.max(1, Math.round(scale * height));
  if (sample.width !== w) sample.width = w;
  if (sample.height !== h) sample.height = h;
  const ctx = sample.getContext('2d', {willReadFrequently:true});
  ctx.drawImage(source, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

function encodeJPEG(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob?.size ? resolve(blob) : reject(new Error('无法生成图片，请重试。')), 'image/jpeg', 0.94);
  });
}

async function showCamera(view) {
  const {signal} = view;
  const video = document.createElement('video');
  video.playsInline = true;
  video.autoplay = video.muted = true;
  video.setAttribute('aria-label', '实时取景');
  view.frame.append(video);
  const draw = outline(view);
  const guide = view.mode === 'page'
    ? [{x:.10,y:.06},{x:.90,y:.06},{x:.90,y:.94},{x:.10,y:.94}]
    : [{x:.06,y:.28},{x:.94,y:.28},{x:.94,y:.72},{x:.06,y:.72}];
  draw(guide, true);
  let stream, timer, point, generation = 0;
  const fit = fitFrame(view, () => stream ? [video.videoWidth, video.videoHeight] : [0, 0]);
  const sample = document.createElement('canvas');
  const shutter = tool(view, '拍照', capture, true);
  shutter.disabled = true;
  const retry = tool(view, '重新取景', startStream);
  retry.hidden = true;
  for (const nativeCamera of [true, false]) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (nativeCamera) input.setAttribute('capture', 'environment');
    input.hidden = true;
    view.tools.append(input);
    tool(view, nativeCamera ? '系统相机' : '从相册选择', () => {
      stop();
      view.hint.textContent = '可重新取景，或继续使用系统相机和相册。';
      try { input.click(); }
      catch { view.hint.textContent = '无法打开系统选图，可重新取景或再次选择。'; }
    });
    input.addEventListener('change', () => {
      if (input.files?.[0]) view.edit(input.files[0]);
    }, {signal});
  }
  function stop() {
    generation++;
    clearInterval(timer);
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    video.pause();
    video.srcObject = null;
    clearCanvas(sample);
    view.frame.hidden = true;
    shutter.disabled = true;
    retry.hidden = false;
  }
  signal.addEventListener('abort', stop, {once:true});
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stop();
      view.hint.textContent = '取景已暂停，可重新取景或从相册选择。';
    }
  }, {signal});
  video.addEventListener('resize', () => { if (stream) fit(); }, {signal});
  function scan() {
    if (!stream || video.readyState < 2 || !video.videoWidth || !video.videoHeight || document.hidden) return;
    try {
      const data = analysisData(sample, video, video.videoWidth, video.videoHeight, 448);
      const found = suggestQuad(data, {mode:view.mode, point});
      draw(found || guide, !found);
    } catch { draw(guide, true); }
  }
  view.frame.addEventListener('click', event => {
    if (view.mode === 'question') {
      point = pagePoint(view.frame, event);
      scan();
    }
  }, {signal});
  async function startStream() {
    stop();
    const current = generation;
    if (document.hidden) {
      view.hint.textContent = '取景已暂停，可重新取景或从相册选择。';
      return;
    }
    retry.hidden = true;
    view.hint.textContent = '正在打开后置相机…';
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('unavailable');
      const opened = await navigator.mediaDevices.getUserMedia({
        audio:false, video:{facingMode:{ideal:'environment'}, width:{ideal:3840}, height:{ideal:2160}}
      });
      // A permission sheet can resolve after cancel, account change, or a native picker.
      if (current !== generation) {
        opened.getTracks().forEach(track => track.stop());
        return;
      }
      stream = opened;
      for (const track of opened.getVideoTracks()) track.addEventListener('ended', () => {
        if (current !== generation) return;
        stop();
        view.hint.textContent = '相机已断开，可重新取景或从相册选择。';
      }, {once:true, signal});
      video.srcObject = opened;
      await video.play();
      if (current !== generation) return;
      fit();
      shutter.disabled = false;
      view.hint.textContent = view.mode === 'page' ? '让纸张四角进入画面，再拍照。' : '对准整道题，轻点题目可调整取景框。';
      scan();
      timer = setInterval(scan, 650);
    } catch (error) {
      if (current !== generation) return;
      stop();
      view.hint.textContent = error.name === 'NotAllowedError'
        ? '未获得相机权限，可使用系统相机或从相册选择。'
        : '实时取景暂不可用，可使用系统相机或从相册选择。';
    }
  }
  async function capture() {
    if (shutter.disabled || !video.videoWidth || !video.videoHeight) return;
    const current = generation;
    shutter.disabled = true;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    try {
      canvas.getContext('2d').drawImage(video, 0, 0);
      const jpeg = await encodeJPEG(canvas);
      if (current === generation) view.edit(new File([jpeg], '拍摄.jpg', {type:'image/jpeg'}), point);
    } catch {
      if (current === generation) {
        shutter.disabled = false;
        view.hint.textContent = '拍摄失败，请重拍或使用系统相机。';
      }
    } finally { clearCanvas(canvas); }
  }
  await startStream();
}

// Draw only the selected region at export resolution. A small problem on a large
// page retains its source detail without allocating the full camera image as a canvas.
function regionCanvas(canvas, image, turns, quad, longEdge) {
  const iw = image.naturalWidth, ih = image.naturalHeight;
  const width = turns % 2 ? ih : iw, height = turns % 2 ? iw : ih;
  const xs = quad.map(p => p.x), ys = quad.map(p => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  const w = Math.max(...xs) - x, h = Math.max(...ys) - y;
  const scale = Math.min(1, longEdge / Math.max(w * width, h * height));
  canvas.width = Math.max(1, Math.round(w * width * scale));
  canvas.height = Math.max(1, Math.round(h * height * scale));
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  if (!ctx) throw new Error('当前浏览器无法处理这张图片。');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(canvas.width / (w * width), canvas.height / (h * height));
  ctx.translate((.5 - x) * width, (.5 - y) * height);
  ctx.rotate(turns * Math.PI / 2);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, -iw / 2, -ih / 2);
  return quad.map(p => ({x:clamp((p.x - x) / w), y:clamp((p.y - y) / h)}));
}

async function sourceType(source) {
  if (!(source instanceof Blob) || !source.size) throw new Error('请选择一张非空的图片。');
  if (source.size > SOURCE_LIMIT) throw new Error('图片超过 30 MB，请先裁剪或选择较小的照片。');
  const header = new Uint8Array(await source.slice(0, 64).arrayBuffer());
  return imageType(header);
}

async function decodePhoto(source, type, signal) {
  if (signal.aborted) return null;
  const image = new Image();
  const url = photoSourceURL(source, type);
  signal.addEventListener('abort', () => {
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  }, {once:true});
  image.src = url;
  try { await image.decode(); }
  catch {
    if (signal.aborted) return null;
    throw new Error(type === 'image/heif' ? '此浏览器无法打开 HEIF/HEIC，请用系统相机拍照或选择 JPG 图片。' : '图片无法读取，请重新拍摄或选图。');
  }
  if (signal.aborted) return null;
  if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 80_000_000) {
    throw new Error('图片尺寸无法处理，请先裁剪或选择较小的照片。');
  }
  return image;
}

function rememberJPEG(jpeg, source, turns, quad, isFullHEIC) {
  const name = (source.name || '题图').replace(/\.[^.]+$/, '') + '.jpg';
  const result = new File([jpeg], name, {type:'image/jpeg'});
  edits.set(result, {source, turns, quad});
  if (isFullHEIC) compatibleOriginals.set(source, result);
  return result;
}

// The attachment store accepts these three web formats. Only convert a HEIC
// original when the caller needs a full-frame version for its existing draft.
export async function compatiblePhoto(file, {signal} = {}) {
  if (signal?.aborted) return null;
  if (compatibleOriginals.has(file)) return compatibleOriginals.get(file);
  const type = await sourceType(file);
  if (signal?.aborted) return null;
  if (type !== 'image/heif') return file;
  const lifetime = new AbortController(), release = () => lifetime.abort();
  signal?.addEventListener('abort', release, {once:true});
  const canvas = document.createElement('canvas'), quad = fullPage();
  try {
    const image = await decodePhoto(file, type, lifetime.signal);
    if (!image) return null;
    regionCanvas(canvas, image, 0, quad, 3200);
    const jpeg = await encodeJPEG(canvas);
    return lifetime.signal.aborted ? null : rememberJPEG(jpeg, file, 0, quad, true);
  } finally {
    signal?.removeEventListener('abort', release);
    release();
    clearCanvas(canvas);
  }
}

async function showEditor(view, file, point) {
  const {signal} = view, source = originalPhoto(file);
  if (view.retake) tool(view, '重拍', view.retake);
  view.hint.textContent = '正在读取照片…';
  const type = await sourceType(source);
  const image = await decodePhoto(source, type, signal);
  if (!image || signal.aborted) return;
  const preview = document.createElement('canvas'), sample = document.createElement('canvas');
  signal.addEventListener('abort', () => {
    clearCanvas(preview);
    clearCanvas(sample);
  }, {once:true});
  const saved = edits.get(file);
  let turns = saved?.turns || 0, quad, data, busy = false;
  const handles = [];
  preview.setAttribute('aria-label', '待调整的照片');
  view.frame.append(preview);
  const draw = outline(view);
  const fit = fitFrame(view, () => [preview.width, preview.height]);
  function renderImage() {
    regionCanvas(preview, image, turns, fullPage(), 1600);
    data = analysisData(sample, preview, preview.width, preview.height, 600);
    fit();
  }
  function renderSelection() {
    draw(quad);
    handles.forEach((handle, index) => {
      const {x, y} = quad[index];
      handle.style.left = (x * 100) + '%';
      handle.style.top = (y * 100) + '%';
      handle.setAttribute('aria-label', cornerNames[index] + '，横向 ' + Math.round(x * 100) + '%，纵向 ' + Math.round(y * 100) + '%，方向键微调');
    });
  }
  renderImage();
  const suggestion = saved?.quad || suggestQuad(data, {mode:view.mode, point});
  quad = suggestion || fullPage();
  view.hint.textContent = suggestion
    ? (view.mode === 'page' ? '核对整页边缘，可拖动四角调整。' : '轻点目标题，或拖动四角调整范围。')
    : '暂用完整照片，可拖动四角' + (view.mode === 'page' ? '框住整页。' : '或轻点目标题。');
  function move(index, position) {
    if (busy) return;
    const next = quad.map((p, i) => index === i ? position : p);
    if (validQuad(next)) {
      quad = next;
      renderSelection();
    }
  }
  for (let i = 0; i < 4; i++) {
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'ps-corner';
    view.frame.append(handle);
    handles.push(handle);
    let drag;
    handle.addEventListener('pointerdown', e => {
      if (busy || drag || e.button !== 0) return;
      const p = pagePoint(view.frame, e);
      drag = {id:e.pointerId, dx:quad[i].x - p.x, dy:quad[i].y - p.y};
      handle.setPointerCapture(e.pointerId);
      e.preventDefault();
    }, {signal});
    handle.addEventListener('pointermove', e => {
      if (drag?.id !== e.pointerId) return;
      const p = pagePoint(view.frame, e);
      move(i, {x:clamp(p.x + drag.dx), y:clamp(p.y + drag.dy)});
    }, {signal});
    handle.addEventListener('lostpointercapture', () => { drag = null; }, {signal});
    handle.addEventListener('keydown', e => {
      const directions = {ArrowUp:[0,-1], ArrowDown:[0,1], ArrowLeft:[-1,0], ArrowRight:[1,0]};
      const step = e.shiftKey ? .025 : .005, d = directions[e.key];
      if (!d) return;
      e.preventDefault();
      move(i, {x:clamp(quad[i].x + d[0] * step), y:clamp(quad[i].y + d[1] * step)});
    }, {signal});
  }
  renderSelection();
  preview.addEventListener('click', e => {
    if (busy || view.mode !== 'question') return;
    const found = suggestQuad(data, {mode:view.mode, point:pagePoint(view.frame, e)});
    if (found) {
      quad = found;
      renderSelection();
    }
    view.hint.textContent = found ? '已选中这道题，可拖动四角微调。' : '未找到题目边界，可拖动四角手动框选。';
  }, {signal});
  tool(view, '旋转', () => {
    if (busy) return;
    turns = (turns + 1) % 4;
    quad = [quad[3], ...quad.slice(0, 3)].map(clockwise);
    renderImage();
    renderSelection();
    view.hint.textContent = '已顺时针旋转 90°。';
  });
  tool(view, '恢复原图', () => {
    if (busy) return;
    turns = 0;
    quad = fullPage();
    renderImage();
    renderSelection();
    view.hint.textContent = '已恢复完整照片。';
  });
  const use = tool(view, '用这张', async () => {
    if (busy) return;
    busy = use.disabled = true;
    const full = fullPage();
    const unchanged = quad.every((p, i) => Math.abs(p.x - full[i].x) < 1e-8 && Math.abs(p.y - full[i].y) < 1e-8);
    if (!turns && unchanged) {
      if (type !== 'image/heif') {
        edits.set(source, {source, turns, quad});
        return view.finish(source);
      }
      if (compatibleOriginals.has(source)) return view.finish(compatibleOriginals.get(source));
    }
    view.hint.textContent = '正在生成图片…';
    const input = document.createElement('canvas');
    let output;
    try {
      const relative = regionCanvas(input, image, turns, quad, 3200);
      output = unchanged ? input : await rectifiedCanvas(input, relative, {longEdge:3000, signal});
      if (signal.aborted) return;
      const jpeg = await encodeJPEG(output);
      if (signal.aborted) return;
      view.finish(rememberJPEG(jpeg, source, turns, quad, unchanged && !turns && type === 'image/heif'));
    } catch {
      if (!signal.aborted) view.hint.textContent = '图片处理失败，可重试或恢复原图。';
    } finally {
      clearCanvas(input);
      if (output !== input) clearCanvas(output);
      busy = use.disabled = false;
    }
  }, true);
}
