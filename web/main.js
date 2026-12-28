import { asDataURL, preparePicture, putPicture, removePicture, setPictureUser, SOURCE_LIMIT } from './pictures.js';
import { openPhotoDraft } from './photo-drafts.js';
import { bindAccount } from './account.js';
import { newQuestionKey, replyDraftPrefix, studyViewKey, tabHasUser } from './session-data.js';
import { createChangelog } from './changelog.js';
import { beginLoading, loadModule, loadStylesheet } from './loading.js';

const byId = id => document.getElementById(id);
const panels = {home: byId('home'), detail: byId('detail'), book: byId('book'), trash: byId('trash'), exam:byId('exam'), homework:byId('homework')};
const changesPanel = byId('changelog-page');
const navHome = byId('nav-home');
const navBook = byId('nav-book');
const changesLink = byId('nav-changelog');
const question = byId('question');
const narrowScreen = matchMedia('(max-width:740px)');
const tabletScreen = matchMedia('(min-width:741px) and (max-width:1023px)');
const rail = byId('app-nav');
const railToggle = byId('rail-toggle');
const mobileMenu = byId('mobile-menu');
const shortcut = byId('mobile-shortcut');
let drawerOpen = false;
let compactPreference;
try {
  const saved = localStorage.getItem('huihui.sidebar.compact');
  if (saved !== null) compactPreference = saved === 'true';
} catch {}

function syncNavigation() {
  const mobile = narrowScreen.matches;
  if (!mobile) drawerOpen = false;
  const open = mobile && drawerOpen;
  const compact = !mobile && (compactPreference ?? tabletScreen.matches);
  document.body.classList.toggle('rail-compact', compact);
  document.body.classList.toggle('drawer-open', open);
  byId('rail-backdrop').hidden = !open;
  byId('mobile-bar').hidden = !mobile;
  byId('mobile-bar').inert = open;
  byId('workspace').inert = open;
  document.querySelector('.skip-link').inert = open;
  mobileMenu.setAttribute('aria-expanded', String(open));
  rail.inert = mobile && !open;
  if (open) {
    rail.setAttribute('role','dialog');
    rail.setAttribute('aria-modal','true');
  } else {
    rail.removeAttribute('role');
    rail.removeAttribute('aria-modal');
  }
  railToggle.title = compact ? '展开侧栏' : '收起侧栏';
  railToggle.setAttribute('aria-label',railToggle.title);
  railToggle.setAttribute('aria-expanded',String(!compact));
}
function closeDrawer(restoreFocus) {
  if (!drawerOpen) return;
  drawerOpen = false;
  syncNavigation();
  if (restoreFocus) mobileMenu.focus({preventScroll:true});
}
railToggle.addEventListener('click', () => {
  compactPreference = !document.body.classList.contains('rail-compact');
  try { localStorage.setItem('huihui.sidebar.compact', String(compactPreference)); } catch {}
  syncNavigation();
});
mobileMenu.addEventListener('click', () => {
  drawerOpen = true;
  syncNavigation();
  byId('rail-close').focus({preventScroll:true});
});
byId('rail-close').addEventListener('click', () => closeDrawer(true));
byId('rail-backdrop').addEventListener('click', () => closeDrawer(true));
rail.addEventListener('keydown', event => {
  if (!drawerOpen) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDrawer(true);
  }
  if (event.key !== 'Tab') return;
  const stops = Array.from(rail.querySelectorAll('button:not(:disabled), a[href]')).filter(el => el.getClientRects().length);
  const edge = event.shiftKey ? stops[0] : stops.at(-1);
  if (document.activeElement === edge) {
    event.preventDefault();
    (event.shiftKey ? stops.at(-1) : stops[0]).focus();
  }
});
function respondToWidth() {
  const focus = document.activeElement;
  syncNavigation();
  if (narrowScreen.matches && rail.inert && rail.contains(focus)) mobileMenu.focus();
  else if (!narrowScreen.matches && (byId('mobile-bar').contains(focus) ||
    (rail.contains(focus) && !focus.getClientRects().length))) railToggle.focus();
}
narrowScreen.addEventListener('change', respondToWidth);
tabletScreen.addEventListener('change', respondToWidth);

let view, studyView, studyHash, lastStudyFocus;
let viewRevision = 0;
let homePhotoEdit;
let studyModuleReady = false, moduleWait, shellReady;

function prepareStudyPanel(name) {
  if (studyModuleReady) return;
  const panel = panels[name];
  const title = {book:location.hash === '#book/review' ? '原题复习' : '我的错题本',
    trash:'回收站', detail:location.hash.includes('/practice/') ? '同类练习' : '题目讲解'}[name];
  if (moduleWait?.panel === panel && moduleWait?.title === title) return;
  moduleWait?.finish();
  moduleWait = null;
  if (!title) return;
  panel.innerHTML = `<section class="study-wrap ${name === 'detail' ? 'study-detail' : 'study-book'}">
    <div class="study-heading"><h1 tabindex="-1">${title}</h1></div>
    <div data-page-content aria-hidden="true"></div><p class="study-caption" role="status"></p></section>`;
  const content = panel.querySelector('[data-page-content]');
  const message = name === 'detail' ? '正在读取这段对话…' : name === 'trash' ? '正在读取回收站…' :
    title === '原题复习' ? '正在读取要复习的原题…' : '正在读取错题本…';
  const finish = beginLoading(panel, {status:panel.querySelector('[role=status]'), message,
    placeholder:() => { content.innerHTML = '<span class="loading-line"></span><span class="loading-line"></span>'; }});
  moduleWait = {panel, title, finish};
}
function takePageWait(panel, title) {
  if (moduleWait?.panel !== panel || moduleWait.title !== title) return null;
  const {finish} = moduleWait;
  moduleWait = null;
  return finish;
}
function showPanel(name, moveFocus = true) {
  prepareStudyPanel(name);
  const fromDrawer = drawerOpen;
  closeDrawer(false);
  for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== name;
  changesPanel.hidden = name !== 'changelog';
  if (isBatch(name)) void openBatchPanel(name);
  else batches?.close();
  for (const [tab, selected] of [[navHome, name === 'home'], [navBook, name === 'book' || name === 'trash'], [changesLink, name === 'changelog'], [byId('nav-exam'),name === 'exam'], [byId('nav-homework'),name === 'homework']]) {
    if (selected) tab.setAttribute('aria-current', name === 'trash' ? 'location' : 'page');
    else tab.removeAttribute('aria-current');
  }
  document.title = '会会 · ' + ({home: '解题台', book: '错题本', trash: '回收站', detail: '题目讲解', changelog:'更新日志', exam:'上传考卷', homework:'批改作业'})[name];
  shortcut.setAttribute('aria-label', name !== 'home' ? '问新题' : '打开错题本');
  shortcut.querySelector('use').setAttribute('href', name !== 'home' ? '#compose-icon' : '#book-icon');
  if (moveFocus && (fromDrawer || (view && view !== name))) {
    byId('workspace').focus({preventScroll: true});
    window.scrollTo(0, 0);
  }
  if (view !== name) { viewRevision++; homePhotoEdit?.abort(); }
  view = name;
  shellReady?.();
  shellReady = null;
}
let study, studyReady, changes, visit, activeUser;
const isBatch = name => name === 'exam' || name === 'homework';
let batches, batchSession;

window.addEventListener('huihui-batch-status', ({ detail }) => {
  for (const kind of ['exam','homework']) {
    const button = byId('nav-' + kind);
    const { running, unread } = detail[kind];
    const description = [running && `${running} 份处理中`, unread && `${unread} 份新报告`].filter(Boolean);
    button.querySelector('.batch-indicator')?.remove();
    button.setAttribute('aria-label', [button.title, ...description].join('，'));
    if (!running && !unread) continue;
    const icon = document.createElement('i');
    icon.className = 'batch-indicator ' + (running ? 'recent-pending' : 'recent-unread');
    icon.setAttribute('aria-hidden','true');
    button.append(icon);
  }
});
async function batchController() {
  const {createBatchPages}=await loadModule(new URL('./batches.js', import.meta.url));
  return batches ??= createBatchPages(batchSession, () => study?.refresh());
}
async function openBatchPanel(kind,attempt=0) {
  const route = location.hash, panel = panels[kind];
  const wanted = () => !panel.hidden && location.hash === route && tabHasUser(activeUser) && !isChangelog();
  try {
    const [controller] = await Promise.all([batchController(),loadStylesheet(new URL('./batches.css', import.meta.url))]);
    if (wanted()) controller.open(panel,kind,route.split('/')[1] || '');
  } catch {
    if (!wanted()) return;
    if (attempt===2 && !panel.children.length) {
      const state=document.createElement('p');
      state.className='study-caption';state.setAttribute('role','status');
      state.textContent='正在重新连接，恢复后会自动打开。';panel.append(state);
    }
    setTimeout(()=>{if(wanted()) void openBatchPanel(kind,attempt+1);},Math.min(30000,1000*2**Math.min(attempt,5)));
  }
}
const isChangelog = () => new URLSearchParams(location.search).get('view') === 'changelog';
function navigate(name) {
  if (visit && isChangelog()) return;
  if (studyHash !== location.hash) lastStudyFocus = null;
  studyHash = location.hash;
  studyView = name;
  showPanel(name);
}
byId('workspace').addEventListener('focusin', event => {
  if (!visit && panels[studyView]?.contains(event.target)) lastStudyFocus = event.target;
});

function routePanel() {
  let route = location.hash.slice(1);
  if (!route) {
    try { route = JSON.parse(sessionStorage.getItem(studyViewKey(activeUser)))?.view || ''; } catch {}
  }
  if (isBatch(route.split('/')[0])) return route.split('/')[0];
  if (route === 'detail' || route.startsWith('q/')) return 'detail';
  if (route === 'book' || route === 'book/review' || route === 'recap') return 'book';
  return route === 'trash' ? 'trash' : 'home';
}

function leaveChanges(forNavigation = false) {
  if (!visit) return;
  const prior = visit;
  visit = null;
  changes.close();
  if (forNavigation) {
    study?.resumeView({navigating:true});
    return;
  }
  const sameRoute = prior.hash === location.hash && prior.panel;
  showPanel(sameRoute ? prior.panel : routePanel(), false);
  study?.resumeView();
  if (sameRoute && view === prior.panel && location.hash === prior.hash) {
    document.title = prior.title;
    const focus = prior.focus;
    const target = focus?.isConnected ? focus : focus?.id ? byId(focus.id) : null;
    const visible = target && !target.closest('[hidden],[inert]') && target.getClientRects().length;
    (visible ? target : narrowScreen.matches ? mobileMenu : changesLink).focus({preventScroll:true});
    if (visible && prior.selection) target.setSelectionRange(...prior.selection);
  }
}

function syncChanges() {
  if (!isChangelog()) { leaveChanges(); return; }
  if (visit) return;
  const focus = lastStudyFocus;
  visit = {hash:studyHash, panel:studyView, title:document.title, focus,
    selection:focus instanceof HTMLTextAreaElement ? [focus.selectionStart,focus.selectionEnd,focus.selectionDirection] : null};
  study?.suspendView();
  closeDrawer(false);
  changes.open(() => {
    if (!visit || !isChangelog() || view === 'changelog') return;
    showPanel('changelog');
    window.scrollTo(0,0);
    byId('changelog-title').focus({preventScroll:true});
  });
}

function backFromChanges() {
  if (history.state?.huihuiChangelog) { history.back(); return; }
  const url = new URL(location.href);
  url.searchParams.delete('view');
  history.replaceState(history.state, '', url);
  syncChanges();
}

changesLink.addEventListener('click', event => {
  if (!changes || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (visit && isChangelog()) {
    if (drawerOpen) {
      closeDrawer(false);
      (changesPanel.hidden ? mobileMenu : byId('changelog-title')).focus({preventScroll:true});
    }
    return;
  }
  if (!isChangelog()) {
    const url = new URL(location.href);
    url.searchParams.set('view', 'changelog');
    history.pushState({huihuiChangelog:true}, '', url);
  }
  syncChanges();
});
window.addEventListener('popstate', () => { if (changes) syncChanges(); });
// The recent list owns its button handlers. Release the underlying study view before they run.
rail.addEventListener('click', event => {
  if (event.target.closest('[data-recent]')) leaveChanges(true);
}, true);
const attachments = [];
const pictureQueue = [];
const maxPictures = 8;
let photoDraft, manifestSaved = true;
export async function openStudy(session, isCurrent = () => true, onShellReady) {
  if (!isCurrent()) return;
  shellReady = onShellReady;
  activeUser = session.userId;
  batchSession = session;
  setPictureUser(activeUser);
  let pendingBatchTimer;
  function resumeBatchUploads() {
    if (document.hidden || !isCurrent()) return;
    try {
      const prefix=replyDraftPrefix(activeUser)+'batches.'+session.draftCycle+'.';
      if (Object.keys(sessionStorage).some(key=>key.startsWith(prefix) && (key.endsWith('.intent') || key===prefix+'display-receipts' || key===prefix+'watch'))) {
        void batchController().then(controller=>controller.resume()).catch(()=>{
          clearTimeout(pendingBatchTimer);pendingBatchTimer=setTimeout(resumeBatchUploads,5000);
        });
      }
    } catch {}
  }
  resumeBatchUploads();
  window.addEventListener('online',resumeBatchUploads);
  byId('logout').title = session.username + ' · 退出登录';
  const loadStyles = () => loadStylesheet(new URL('./study.css', import.meta.url));
  // initStudy owns the inline failure and retry; this starts its stylesheet alongside the module.
  void loadStyles().catch(() => {});
  changes = createChangelog(changesPanel, session, backFromChanges, isCurrent);
  document.body.classList.add('signed-in');
  const keepAccountOpening = bindAccount(session, () => closeDrawer(true));
  rail.hidden = false;
  syncNavigation();
  try { question.value = sessionStorage.getItem(draftKey()) || ''; } catch {}
  photoDraft = openPhotoDraft(activeUser, session.draftCycle, () => isCurrent() && tabHasUser(session.userId));
  for (const {id, staged} of photoDraft.initial) attachments.push({id, staged, phase:'restoring'});
  renderPictures();
  for (const picture of attachments) void restorePicture(picture);
  if (isChangelog()) syncChanges();
  else navigate(routePanel());
  studyReady = import('./study.js').then(({initStudy}) => {
    if (!isCurrent()) return null;
    studyModuleReady = true;
    const shellURL = location.href;
    let initializing = true;
    study = initStudy({...panels, userId:activeUser, loadStyles, takePageWait, suspended:isChangelog(),
      modelOffline:() => session.offline === true,
      operationFeedbackEnabled:session.operationFeedback === true, isCurrentSession:isCurrent, onNavigate(name) {
      // The shell already displayed this page. Its first render can normalize the URL.
      if (initializing && view === name) {
        if (isBatch(name) && shellURL !== location.href) void openBatchPanel(name);
        keepAccountOpening(shellURL);
        studyHash = location.hash;
        return;
      }
      navigate(name);
    }, onCount(n) {
      const count = byId('count');
      count.hidden = n === 0;
      count.textContent = n;
    }});
    initializing = false;
    moduleWait?.finish();
    moduleWait = null;
    return study;
  });
  await studyReady;
  return () => { if (isCurrent() && !isChangelog()) return study?.restoreRoute(); };
}
function openLearningPage(name, focusComposer = false) {
  leaveChanges(true);
  if (study) {
    if (isBatch(name)) study.openBatch(name);
    else if (name === 'home') study.openHome();
    else study.openBook();
  } else {
    // Navigation can start while the study module downloads. Its initialization reads the latest URL.
    const url = new URL(location.href);
    if (isChangelog()) url.searchParams.delete('view');
    url.hash = name;
    if (url.href !== location.href) history.pushState(null, '', url);
    navigate(name);
  }
  if (focusComposer) question.focus({preventScroll:true});
}
navHome.addEventListener('click', () => openLearningPage('home',true));
for (const id of ['rail-brand','mobile-brand']) byId(id).addEventListener('click', () => openLearningPage('home'));
shortcut.addEventListener('click', () => view !== 'home' ? openLearningPage('home',true) : openLearningPage('book'));
navBook.addEventListener('click', () => openLearningPage('book'));
for (const kind of ['exam', 'homework']) byId('nav-' + kind).addEventListener('click', () => openLearningPage(kind));

const draftKey = () => newQuestionKey(activeUser);
let draftRevision = 0;
question.addEventListener('input', () => {
  if (!tabHasUser(activeUser)) return;
  draftRevision++;
  try { sessionStorage.setItem(draftKey(), question.value); } catch {}
});
const form = byId('composer');
const fileField = byId('pick-picture');
const attachButton = byId('attach');
const cameraButton = byId('take-picture');
let uploading = false, preparing = false;
window.addEventListener('huihui-preview-before-refresh', event => {
  if (uploading || preparing || homePhotoEdit || unsavedPictures()) event.preventDefault();
});
window.addEventListener('pagehide', () => homePhotoEdit?.abort());
function unsavedPictures() {
  return attachments.length && (!manifestSaved || attachments.some(photo => !photo.cached && photo.phase !== 'restoring'));
}
window.addEventListener('beforeunload', event => {
  if (tabHasUser(activeUser) && unsavedPictures()) { event.preventDefault(); event.returnValue = ''; }
});
let composeIssue = '';
const feedback = (text = composeIssue) => {
  composeIssue = text;
  const storageIssue = attachments.length && (!manifestSaved || attachments.some(photo => photo.storageFailed))
    ? '当前设备暂时无法保存题图草稿，请在离开前发送或保留原图。' : '';
  const message = [text, storageIssue].filter(Boolean).join(' ');
  byId('compose-error').textContent = message;
  byId('compose-error').hidden = !message;
};
function rememberPictures() {
  manifestSaved = photoDraft.order(attachments);
  feedback();
}
async function cachePicture(picture, file, prepared) {
  try {
    if (await photoDraft.write(picture.id, file, prepared, picture.original)) {
      picture.cached = true;
      picture.storageFailed = false;
    }
  } catch { picture.storageFailed = !picture.cached; }
  if (attachments.includes(picture)) feedback();
}
async function restorePicture(picture) {
  picture.phase = 'restoring';
  if (picture.error === composeIssue) feedback('');
  renderPictures();
  try {
    const saved = await photoDraft.read(picture.id);
    if (!attachments.includes(picture) || !tabHasUser(activeUser)) return;
    if (!saved?.bytes) throw new Error();
    const file = new Blob([saved.bytes], {type:saved.type});
    picture.original = saved.originalBytes ? new Blob([saved.originalBytes], {type:saved.originalType}) : undefined;
    picture.editFile = picture.original || file;
    if (saved.prepared) {
      picture.url = await asDataURL(file);
      picture.cached = true;
      picture.phase = 'ready';
    } else {
      picture.cached = true;
      picture.file = file;
      picture.phase = 'queued';
      pictureQueue.push(picture);
      void prepareQueue();
    }
  } catch {
    picture.phase = 'restore-error';
    picture.error = '草稿题图暂时读不到，请点图重试，或移除后重新添加。';
    if (attachments.includes(picture)) feedback(picture.error);
  }
  renderPictures();
}
const preview = byId('picture-preview');
const previewImage = byId('preview-image');
const zoom = byId('preview-zoom');
function setPreviewZoom(enlarged) {
  previewImage.style.width = enlarged
    ? Math.max(previewImage.naturalWidth, previewImage.clientWidth * 2) + 'px' : '';
  previewImage.classList.toggle('enlarged', enlarged);
  zoom.setAttribute('aria-pressed', String(enlarged));
  zoom.textContent = enlarged ? '缩小' : '放大';
}
zoom.addEventListener('click', () => setPreviewZoom(zoom.getAttribute('aria-pressed') !== 'true'));
byId('preview-close').addEventListener('click', () => preview.close());
preview.addEventListener('close', () => {
  previewImage.removeAttribute('src');
  setPreviewZoom(false);
  byId(preview.dataset.trigger)?.focus({preventScroll:true});
});
function openPreview(picture, index, trigger) {
  const description = '图 ' + (index + 1) + ' / ' + attachments.length;
  byId('preview-title').textContent = description;
  previewImage.alt = '待提交题图 ' + (index + 1);
  previewImage.src = picture.url;
  preview.dataset.trigger = trigger.id;
  byId('preview-edit').onclick = () => {
    preview.close();
    void editHomePhoto(picture.editFile, picture);
  };
  preview.showModal();
  byId('preview-close').focus();
}
const pictureRows = new WeakMap();
function pictureRow(picture) {
  const li = document.createElement('li');
  li.innerHTML = '<button type="button" class="attachment-preview"></button><span class="attachment-number"></span><div><button type="button">←</button><button type="button">×</button></div><span class="attachment-status" role="status"></span>';
  const [open, move, remove] = li.querySelectorAll('button');
  const row = {li, open, move, remove, caption:li.querySelector('.attachment-number'), status:li.lastElementChild};
  open.addEventListener('click', () => {
    if (picture.url) openPreview(picture, attachments.indexOf(picture), open);
    else if (picture.phase === 'restore-error') void restorePicture(picture);
    else if (picture.phase === 'prepare-error') {
      picture.phase = 'queued';
      pictureQueue.push(picture);
      void prepareQueue();
    }
  });
  move.addEventListener('click', () => {
    const index = attachments.indexOf(picture);
    if (index < 1) return;
    [attachments[index-1], attachments[index]] = [picture, attachments[index-1]];
    rememberPictures();
    renderPictures();
  });
  remove.addEventListener('click', async () => {
    const index = attachments.indexOf(picture);
    if (index < 0) return;
    row.finish?.();
    attachments.splice(index,1);
    if (picture.error === composeIssue) feedback('');
    rememberPictures();
    void photoDraft.remove([picture.id]);
    li.remove();
    renderPictures();
    if (picture.staged) {
      try { await removePicture(picture.id); } catch(error) { feedback(error.message); }
    }
  });
  return row;
}
function renderPictures() {
  const strip = byId('attachment');
  strip.hidden = !attachments.length;
  document.querySelector('.photo-limit').textContent = attachments.length ? `${attachments.length} / 8 张` : '最多 8 张';
  if (!attachments.length) { strip.replaceChildren(); return; }
  attachments.forEach((picture,index) => {
    if (!pictureRows.has(picture)) pictureRows.set(picture, pictureRow(picture));
    const row = pictureRows.get(picture), name = '图 ' + (index + 1);
    if (strip.children[index] !== row.li) strip.insertBefore(row.li, strip.children[index] || null);
    row.caption.textContent = name;
    row.move.hidden = attachments.length === 1;
    row.move.disabled = uploading || index === 0;
    row.remove.disabled = uploading;
    row.move.title = row.move.ariaLabel = '将' + name + ' 前移';
    row.remove.title = row.remove.ariaLabel = '移除' + name;
    const failed = ['prepare-error', 'restore-error', 'upload-error'].includes(picture.phase);
    row.open.disabled = uploading || (!picture.url && !failed);
    row.open.ariaLabel = picture.url ? '查看' + name + ' 大图' : (failed ? '重试读取' : '准备') + name;
    if (row.phase === picture.phase) return;
    row.finish?.();
    row.phase = row.li.dataset.phase = picture.phase;
    row.status.textContent = '';
    row.status.removeAttribute('title');
    if (picture.url && !row.open.querySelector('img')) {
      const img = document.createElement('img');
      img.src = picture.url;
      img.alt = '';
      row.open.id = 'preview-' + picture.id;
      row.open.setAttribute('aria-haspopup','dialog');
      row.open.replaceChildren(img, glyph('zoom-icon'));
    }
    if (['queued','preparing','uploading','restoring'].includes(picture.phase)) {
      const message = {queued:'待处理',preparing:'处理中',uploading:'上传中',restoring:'正在恢复'}[picture.phase];
      if (!picture.url) row.open.replaceChildren();
      row.finish = beginLoading(row.open, {status:row.status, message, placeholder:() => {
        if (picture.url) row.status.textContent = message;
        else {
          const line = document.createElement('span');
          line.className = 'loading-line';
          line.setAttribute('aria-hidden','true');
          row.open.replaceChildren(line);
        }
      }});
    } else if (failed) {
      row.status.textContent = {'prepare-error':'处理失败','upload-error':'上传失败','restore-error':'恢复失败'}[picture.phase];
      row.status.title = picture.error;
      if (!picture.url) row.open.textContent = '重试';
    } else row.status.textContent = picture.saved ? '已上传' : '已处理';
  });
}
async function selectPictures(files, original) {
  if (uploading) {
    feedback('这道题正在发送，新的图片还未添加。发送完成后可以再选图。');
    return;
  }
  const available = maxPictures - attachments.length;
  const list = Array.from(files);
  if (list.length > available) {
    feedback('一道题最多可放 8 张图片，请减少所选图片后再试。');
    return;
  }
  const added = list.map(file => ({id:crypto.randomUUID(), file, original, phase:'queued'}));
  attachments.push(...added);
  rememberPictures();
  for (const picture of added) {
    if (picture.file.size <= SOURCE_LIMIT) void cachePicture(picture, picture.file, false);
  }
  pictureQueue.push(...added);
  renderPictures();
  await prepareQueue();
}
async function prepareQueue() {
  if (preparing) return;
  preparing = true;
  const send = form.querySelector('.send');
  send.disabled = true;
  feedback('');
  try {
    while (pictureQueue.length) {
      const picture = pictureQueue.shift();
      if (!attachments.includes(picture)) continue;
      picture.phase = 'preparing';
      renderPictures();
      try {
        const {url, jpeg} = await preparePicture(picture.file, picture.id);
        if (!attachments.includes(picture) || !tabHasUser(activeUser)) continue;
        picture.url = url;
        picture.phase = 'ready';
        picture.editFile ??= picture.file;
        void cachePicture(picture, jpeg, true);
        delete picture.file;
      } catch(error) {
        picture.phase = 'prepare-error';
        picture.error = error.message;
      }
      renderPictures();
    }
  } finally {
    preparing = false;
    send.disabled = false;
  }
  const failures = attachments.flatMap((picture, index) => picture.phase === 'prepare-error'
    ? [`第 ${index + 1} 张题图处理失败：${picture.error}`] : []);
  if (failures.length) feedback(failures.join(' '));
}
attachButton.addEventListener('click', () => fileField.click());
async function editHomePhoto(file, replacing) {
  if (homePhotoEdit || uploading || view !== 'home' || !tabHasUser(activeUser)) return;
  if (!replacing && attachments.length >= maxPictures) {
    feedback('一道题最多可放 8 张图片。');
    return;
  }
  const edit = new AbortController();
  homePhotoEdit = edit;
  const active = () => !edit.signal.aborted && view === 'home' && tabHasUser(activeUser);
  try {
    const studio = await loadModule(new URL('./photo-studio.js', import.meta.url));
    if (!active()) return;
    const options = {mode:'question', signal:edit.signal};
    const result = file ? await studio.editPhoto(file, options) : await studio.takePhoto(options);
    if (!result || !active()) return;
    const source = studio.originalPhoto(result);
    const original = source === result ? undefined : source;
    if (!replacing) {
      await selectPictures([result], original);
      return;
    }
    const prepared = await preparePicture(result);
    const index = attachments.indexOf(replacing);
    if (!active() || index < 0) return;
    const updated = {id:prepared.id, url:prepared.url, editFile:result, original, phase:'ready'};
    attachments[index] = updated;
    pictureRows.get(replacing)?.li.remove();
    rememberPictures();
    renderPictures();
    pictureRows.get(updated)?.open.focus({preventScroll:true});
    await cachePicture(updated, prepared.jpeg, true);
    void photoDraft.remove([replacing.id]);
    if (replacing.staged) await removePicture(replacing.id);
  } catch (error) {
    if (active()) feedback(error.message || '暂时无法处理图片，请重新选择。');
  } finally {
    homePhotoEdit = null;
  }
}
cameraButton.addEventListener('click', () => void editHomePhoto());
fileField.addEventListener('change', () => {
  const files = Array.from(fileField.files);
  fileField.value = '';
  if (files.length === 1) void editHomePhoto(files[0]);
  else if (files.length) void selectPictures(files);
});
form.addEventListener('paste', e => {
  const files = [...e.clipboardData.items].filter(item => item.kind === 'file' && item.type.startsWith('image/'))
    .map(item => item.getAsFile()).filter(Boolean);
  if (files.length) { e.preventDefault(); selectPictures(files); }
});
form.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
form.addEventListener('drop', e => { if(e.dataTransfer.files.length) {e.preventDefault(); selectPictures(e.dataTransfer.files);} });
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (uploading || preparing || homePhotoEdit || !studyReady) return;
  const text = question.value;
  const pictures = attachments.slice();
  const revision = draftRevision;
  const submittedFromView = viewRevision;
  const unreadable = pictures.findIndex(picture => !picture.url);
  if (unreadable >= 0) {
    feedback(pictures[unreadable].phase === 'restoring' ? '正在恢复题图，请稍后发送。' : `请重试或移除第 ${unreadable + 1} 张题图。`);
    return;
  }
  if (!text.trim() && !pictures.length) {
    feedback('写下题目或添加一张题图，就能开始解题。'); question.focus(); return;
  }
  const button = form.querySelector('.send');
  const icon = button.firstElementChild;
  const submissionId = photoDraft.submission(text.trim(), pictures);
  const notice = form.querySelector('.photo-limit');
  const defaultNotice = notice.textContent;
  uploading = true;
  button.disabled = true;
  button.setAttribute('aria-label', '正在发送提问');
  cameraButton.disabled = attachButton.disabled = true;
  fileField.disabled = true;
  notice.setAttribute('role','status');
  const finishSend = beginLoading(button, {
    placeholder:() => {
      const spinner = document.createElement('span');
      spinner.className = 'recent-pending';
      spinner.setAttribute('aria-hidden','true');
      button.replaceChildren(spinner);
    }});
  renderPictures();
  try {
    feedback('');
    for (const [index, picture] of pictures.entries()) {
      if (picture.saved) continue;
      picture.phase = 'uploading';
      notice.textContent='正在上传第 '+(index+1)+' / '+pictures.length+' 张题图…';
      renderPictures();
      try { await putPicture(picture.id,picture.url); }
      catch (error) {
        picture.phase = 'upload-error';
        picture.error = error.message;
        throw new Error(`第 ${index + 1} 张题图上传失败：${error.message || "请重试。"}`);
      }
      picture.saved = true;
      picture.staged = true;
      rememberPictures();
      picture.phase = 'saved';
      renderPictures();
    }
    const workspace = await studyReady;
    if (!workspace || !tabHasUser(activeUser)) return;
    notice.textContent='正在提交题目…';
    const submitted = await workspace.ask(text.trim(), pictures, {
      submissionId,
      onQueueWait: message => { notice.textContent = message; },
      inBackground:() => isChangelog() || view !== 'home' || viewRevision !== submittedFromView
    });
    if (submitted) {
      if (draftRevision === revision && question.value === text) {
        question.value = '';
        try { sessionStorage.removeItem(draftKey()); } catch {}
      }
      attachments.length = 0;
      photoDraft.accepted();
      rememberPictures();
      void photoDraft.remove(pictures.map(picture => picture.id));
    }
    feedback('');
  } catch(error) { feedback(error.message); }
  finally {
    finishSend();
    button.replaceChildren(icon);
    button.setAttribute('aria-label','发送提问');
    notice.textContent = defaultNotice;
    notice.removeAttribute('role');
    uploading = false;
    button.disabled = cameraButton.disabled = attachButton.disabled = fileField.disabled = false;
    renderPictures();
  }
});
let justComposed = false;
question.addEventListener('compositionend', () => {
  justComposed = true;
  setTimeout(() => { justComposed = false; }, 0);
});
question.addEventListener('keydown', event => {
  const desktop = !navigator.maxTouchPoints && matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (event.key === 'Enter' && !event.shiftKey && (desktop || event.metaKey || event.ctrlKey) && !event.isComposing && !justComposed && event.keyCode !== 229) {
    event.preventDefault();
    form.requestSubmit();
  }
});

function glyph(id, extraClass = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon ' + extraClass);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}
