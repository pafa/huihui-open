import { clearTabUser, confirmTabUser, hasPendingRecordEdits, logoutConfirmed, markLoginBoundary } from './session-data.js';
import { beginLoading } from './loading.js';

const byId = id => document.getElementById(id);
const loginForm = byId('login-form');
const password = byId('password');
const toggle = byId('toggle-password');
const loginError = byId('login-error');
const boot = byId('boot');
const header = document.querySelector('.site-header');
const workspace = byId('workspace');
const aboutPage = new URLSearchParams(location.search).has('about');
const noticeKey = 'shiti.session.notice';
let channel;
try { channel = new BroadcastChannel('shiti-session'); } catch {}
let currentSession;
let restoreStudyRoute;
let entering = false;
let leaving = false;
let checking;
let locked = false;
let previousInert = false;
let openingStudy = false;
let endLoading;
let retryBoot;
let recoveryDialog;
let routeVersion = 0;
let sessionBoundary = 0;

function clearBoot() {
  endLoading?.();
  endLoading = null;
  recoveryDialog?.close();
  recoveryDialog = null;
  retryBoot = null;
  boot.replaceChildren();
  boot.hidden = true;
}

function waitForEntry() {
  if (endLoading) return;
  clearBoot();
  endLoading = beginLoading(boot, {
    placeholder: () => { boot.hidden = false; }, status:boot, message:'正在打开会会…'
  });
}

function showRetry(message, retry) {
  clearBoot();
  boot.hidden = false;
  retryBoot = retry;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '重试';
  button.addEventListener('click', retry);
  if (locked) workspace.inert = false;
  if (locked && document.querySelector('dialog[open]')) {
    // A hidden native modal still makes the rest of the document inert.
    // Keep its unsent fields intact and place the retry on top until verified.
    recoveryDialog = document.createElement('dialog');
    recoveryDialog.setAttribute('aria-label', '确认登录状态');
    recoveryDialog.addEventListener('cancel', event => event.preventDefault());
    recoveryDialog.append(message, button);
    boot.append(recoveryDialog);
    recoveryDialog.showModal();
  } else {
    boot.append(message, button);
  }
}

function lockPrivate() {
  if (locked || aboutPage || !currentSession?.userId) return;
  locked = true;
  window.dispatchEvent(new Event('huihui-session-locked'));
  previousInert = workspace.inert;
  workspace.inert = false;
  document.body.classList.add('session-locked');
}

function unlockPrivate() {
  if (!locked) return;
  locked = false;
  document.body.classList.remove('session-locked');
  workspace.inert = previousInert;
  if (openingStudy) waitForEntry();
  else clearBoot();
}

function reloadSession() {
  if (leaving) return;
  leaving = true;
  document.body.hidden = true;
  if (currentSession?.userId && location.hash) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch {}
  }
  location.reload();
}

function announce(type, userId, draftCycle) {
  const notice = {type, userId, draftCycle};
  if (channel) {
    try { channel.postMessage(notice); return; } catch {}
  }
  try {
    localStorage.setItem(noticeKey, JSON.stringify(notice));
    localStorage.removeItem(noticeKey);
  } catch { /* Visibility and navigation also recheck the server session. */ }
}

function sessionChanged(previous, next) {
  return previous.userId !== next.userId || previous.draftCycle !== next.draftCycle;
}

function retireSession(previous) {
  if (previous.userId) {
    markLoginBoundary(previous.userId);
    clearTabUser(previous.userId, previous.draftCycle);
  }
  reloadSession();
}

function showModelStatus(session) {
  const offline = session.offline === true;
  if (session.userId && !offline && session.voiceEnabled === true) document.body.classList.add('voice-enabled');
  else document.body.classList.remove('voice-enabled');
  byId('preview-note').hidden = session.temporaryPreview !== true;
  byId('model-note').hidden = !offline;
  byId('model-setup').hidden = !offline || !session.localSetup;
  byId('account-setup').hidden = !session.localSetup;
  if (!session.userId) {
    for (const link of byId('landing').querySelectorAll('.landing-start')) {
      link.firstChild.textContent = offline ? '进入题本' : '登录后提问';
    }
  }
}

function verifySession() {
  if (checking) return checking;
  const previous = currentSession;
  const request = getSession().then(next => {
    if (checking !== request || previous !== currentSession || leaving) return false;
    if (previous?.userId && sessionChanged(previous, next)) {
      retireSession(previous);
      return false;
    }
    if (!previous || sessionChanged(previous, next) || (!next.userId && next.configured !== previous.configured)) {
      open(next);
    } else {
      previous.offline = next.offline;
      showModelStatus(next);
      if (next.profile) document.dispatchEvent(new CustomEvent('profile-loaded', {detail:next}));
    }
    unlockPrivate();
    return true;
  }).catch(error => {
    if (checking !== request || previous !== currentSession || leaving) return false;
    throw error;
  }).finally(() => { if (checking === request) checking = null; });
  checking = request;
  return request;
}

let pendingSessionTimer;
let pendingSessionDelay = 1000;
async function checkSession() {
  if (leaving) return;
  if (!checking && !aboutPage && (!currentSession || locked)) waitForEntry();
  try {
    await verifySession();
    window.clearTimeout(pendingSessionTimer);
    pendingSessionTimer = null;
    pendingSessionDelay = 1000;
  } catch (error) {
    if (!aboutPage && hasPendingRecordEdits() && (error.temporary || error instanceof TypeError || error.name === "TimeoutError")) {
      if (!pendingSessionTimer && !document.hidden && !leaving) {
        pendingSessionTimer = window.setTimeout(() => {
          pendingSessionTimer = null;
          if (!document.hidden) void checkSession();
        }, Math.max(pendingSessionDelay, error.retryAfter || 0));
        pendingSessionDelay = Math.min(30000, 2 * pendingSessionDelay);
      }
      return;
    }
    if (!aboutPage && (!currentSession || locked) && retryBoot !== checkSession) {
      showRetry('暂时无法确认登录状态，请检查网络连接。', checkSession);
    }
  }
}

function receiveNotice(notice) {
  if (notice?.type === 'logout' && typeof notice.userId === 'string' && notice.userId) {
    sessionBoundary++;
    markLoginBoundary(notice.userId);
    if (!notice.draftCycle && currentSession?.userId === notice.userId) {
      checking = null;
      lockPrivate();
      void checkSession();
      return;
    }
    clearTabUser(notice.userId, notice.draftCycle);
    if (currentSession?.userId === notice.userId && currentSession.draftCycle === notice.draftCycle) reloadSession();
    else if (!currentSession || locked) { checking = null; void checkSession(); }
  } else if (notice?.type === 'login' || notice === 'login' || notice === 'logout') {
    sessionBoundary++;
    checking = null;
    if (!notice.userId || sessionChanged(currentSession ?? {}, notice)) lockPrivate();
    void checkSession();
  }
}
channel?.addEventListener('message', event => receiveNotice(event.data));
window.addEventListener('storage', event => {
  if (event.key !== noticeKey || !event.newValue) return;
  try { receiveNotice(JSON.parse(event.newValue)); } catch {}
});
window.addEventListener('shiti-check-session', checkSession);

function showPassword(visible) {
  password.type = visible ? 'text' : 'password';
  toggle.textContent = visible ? '隐藏密码' : '显示密码';
  toggle.setAttribute('aria-label', toggle.textContent);
}
toggle.addEventListener('click', () => showPassword(password.type === 'password'));
loginForm.addEventListener('input', () => { loginError.textContent = ''; });

function showGuestPage(moveFocus = false) {
  if (!currentSession || currentSession.userId) return;
  header.hidden = false;
  const login = !!location.hash && !['#welcome','#workspace'].includes(location.hash);
  byId('login').hidden = !login;
  byId('landing').hidden = login;
  byId('guest-nav').hidden = false;
  const guestLink = byId('guest-nav').querySelector('a');
  guestLink.href = login ? '#welcome' : '#login';
  byId('guest-nav-label').textContent = login ? '返回首页' : '登录';
  byId('brand').setAttribute('aria-label', '会会，回到首页');
  byId('setup-note').hidden = currentSession.configured;
  loginForm.hidden = !currentSession.configured;
  loginError.textContent = '';
  if (!login) {
    password.value = '';
    showPassword(false);
  }
  document.title = login ? '会会 · 登录' : '会会 · AI 错题本';
  if (moveFocus) {
    (login && currentSession.configured ? byId('username') : byId('workspace')).focus({preventScroll:true});
    window.scrollTo(0,0);
  }
}

function clearGuestRoute() {
  if (location.hash === '#welcome' || location.hash === '#login') {
    history.replaceState(null, '', location.pathname + location.search);
  }
}
async function restoreLocation() {
  if (aboutPage || leaving) return;
  if (!currentSession?.userId) { showGuestPage(true); return; }
  const version = ++routeVersion;
  const previous = currentSession;
  const target = location.hash;
  const current = () => !leaving && previous === currentSession && version === routeVersion && location.hash === target;
  if (retryBoot === restoreLocation) clearBoot();
  try {
    const verified = await verifySession();
    if (!current()) return;
    // A broadcast can replace an in-flight check without changing this account.
    if (!verified) { void restoreLocation(); return; }
    if (new URLSearchParams(location.search).get('view') !== 'changelog') await restoreStudyRoute?.();
  } catch {
    if (current()) {
      showRetry('暂时无法打开这个页面，请检查网络连接。', restoreLocation);
    }
  }
}
window.addEventListener('hashchange', restoreLocation);
// Hashes belong to login and study routes. Keep in-page navigation local.
for (const region of [byId('guest-nav'), byId('landing')]) {
  for (const button of region.querySelectorAll('[data-jump]')) {
    button.addEventListener('click', () => {
      const {jump, mode} = button.dataset;
      if (mode) byId('demo-' + mode).checked = true;
      const target = byId(jump);
      target.focus({preventScroll:true});
      target.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
    });
  }
}
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  byId('workspace').focus();
});
byId('brand').addEventListener('click', () => {
  if (aboutPage) location.assign('/');
  else if (currentSession && !currentSession.userId) location.hash = 'welcome';
});

function open(session) {
  if (leaving) return;
  confirmTabUser(session.userId, session.draftCycle);
  currentSession = session;
  showModelStatus(session);
  if (aboutPage || !session.userId) {
    clearBoot();
    if (aboutPage) showOverview(Boolean(session.userId));
    else showGuestPage();
    return;
  }
  clearGuestRoute();
  header.hidden = true;
  for (const id of ['guest-nav','login','landing']) byId(id).hidden = true;
  byId('brand').setAttribute('aria-label', '会会，回到解题台');
  openingStudy = true;
  waitForEntry();
  const isCurrent = () => !leaving && currentSession === session;
  void import('./main.js').then(async ({openStudy}) => {
    if (!isCurrent()) return;
    const restore = await openStudy(session, isCurrent, () => {
      if (!isCurrent()) return;
      openingStudy = false;
      if (!locked && !retryBoot) clearBoot();
    });
    if (isCurrent()) restoreStudyRoute = restore;
  }).catch(() => {
    if (isCurrent()) {
      openingStudy = false;
      showRetry('学习空间暂时无法打开。', () => location.reload());
    }
  });
}

async function getSession() {
  const response = await fetch('/api/session', {cache:'no-store', signal:globalThis.AbortSignal?.timeout?.(15000)});
  if (!response.ok) throw Object.assign(new Error('暂时无法确认登录状态。'), {
    temporary:response.status >= 500,
    retryAfter:Math.min(120000, Number(response.headers.get('Retry-After')) * 1000) || 0
  });
  return checkedSession(await response.json());
}
function checkedSession(data) {
  if (data?.userId === null) return data;
  if (!data?.userId || typeof data.userId !== 'string' || !/^[a-f0-9]{32}$/.test(data.draftCycle)) {
    throw new Error('会话信息不完整。');
  }
  return data;
}
function showOverview(signedIn) {
  header.hidden = false;
  byId('landing').hidden = false;
  byId('guest-nav').hidden = false;
  const destination = signedIn ? '/#home' : '/#login';
  const nav = byId('guest-nav').querySelector('a');
  nav.href = destination;
  byId('guest-nav-label').textContent = signedIn ? '回到解题台' : '登录';
  for (const link of byId('landing').querySelectorAll('.landing-start')) {
    link.href = destination;
    link.firstChild.textContent = signedIn ? '回到解题台' : currentSession?.offline ? '进入题本' : '登录后提问';
  }
  byId('brand').setAttribute('aria-label', signedIn ? '会会，回到解题台' : '会会，回到首页');
  document.title = '会会 · 产品介绍';
}
if (aboutPage) showOverview(false);
void checkSession();

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (entering || leaving || !currentSession || currentSession.userId) return;
  const button = byId('login-submit');
  const previous = currentSession;
  const boundary = sessionBoundary;
  entering = true;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = '正在登录…';
  loginError.textContent = '';
  try {
    const response = await fetch('/api/login', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:byId('username').value.trim(), password:password.value})});
    const result = await response.json();
    if (leaving) return;
    if (currentSession !== previous || boundary !== sessionBoundary) {
      // A delayed POST can still have set a cookie after a restore or another login.
      if (response.ok) {
        if (currentSession?.userId && (!result?.userId || sessionChanged(currentSession, result))) lockPrivate();
        checking = null;
        void checkSession();
      }
      return;
    }
    if (!response.ok) {
      loginError.textContent = result.error || '登录失败，请重试。';
      if (response.status === 401) { password.focus(); password.select(); }
      return;
    }
    password.value = '';
    showPassword(false);
    checkedSession(result);
    if (!result.userId) throw new Error('登录结果不完整。');
    checking = null;
    markLoginBoundary(result.userId);
    announce('login', result.userId, result.draftCycle);
    open(result);
  } catch {
    if (!leaving && currentSession === previous) loginError.textContent = '暂时连不上会会，请检查网络后重试。';
  } finally {
    entering = false;
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = '登录';
  }
});

const logout = byId('logout');
async function signOut() {
  const userId = currentSession?.userId;
  if (!userId || leaving || logout.disabled) return;
  const cycle = currentSession.draftCycle;
  logout.disabled = true;
  logout.setAttribute('aria-busy', 'true');
  if (retryBoot === signOut) clearBoot();
  try {
    const response = await fetch('/api/logout', {method:'POST',headers:{'X-Notebook-User':userId}});
    if (!await logoutConfirmed(response)) throw new Error();
    markLoginBoundary(userId);
    await clearTabUser(userId, cycle);
    announce('logout', userId, cycle);
    reloadSession();
  } catch { if (!leaving) showRetry('退出失败，请检查网络连接。', signOut); }
  finally { logout.disabled = false; logout.removeAttribute('aria-busy'); }
}
logout.addEventListener('click', signOut);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void checkSession(); });
window.addEventListener('online', () => {
  if (!leaving && (retryBoot === checkSession || retryBoot === restoreLocation)) void retryBoot();
});
window.addEventListener('pagehide', event => {
  if (event.persisted) { sessionBoundary++; checking = null; lockPrivate(); }
});
window.addEventListener('pageshow', event => {
  if (!event.persisted || leaving) return;
  lockPrivate();
  void checkSession();
});

function watchLocalPreview() {
  const loaded = new URL(import.meta.url).pathname.match(/^\/assets\/([a-f0-9]{64})\/entry\.js$/)?.[1];
  if (!loaded || location.port !== '8746' || !['127.0.0.1', 'localhost'].includes(location.hostname)) return;
  let pending = false;
  let instance;
  let notice;

  async function check() {
    if (document.hidden || pending || leaving) return;
    pending = true;
    try {
      const response = await fetch('/api/health', {cache:'no-store', signal:AbortSignal.timeout(3500)});
      if (!response.ok) return;
      const service = await response.json();
      if (service.product !== 'huihui' || !/^[a-f0-9]{64}$/.test(service.instance) ||
        !/^[a-f0-9]{64}$/.test(service.release)) return;
      instance ??= service.instance;
      if (service.instance !== instance || service.release === loaded) {
        notice?.remove();
        notice = null;
        return;
      }
      if (document.hidden || leaving) return;
      const editing = Array.from(document.querySelectorAll('textarea, input:not([type]), input[type="text"], input[type="password"], input[type="search"]'))
        .some(field => field.value && field.getClientRects().length);
      if (entering || editing || document.querySelector('dialog[open]') ||
        !window.dispatchEvent(new Event('huihui-preview-before-refresh', {cancelable:true}))) {
        if (!notice) {
          notice = document.createElement('p');
          notice.className = 'preview-update';
          notice.setAttribute('role', 'status');
          notice.textContent = '新版预览已就绪，完成当前操作后会自动刷新。';
          document.body.append(notice);
        }
        return;
      }
      // A preview update keeps the current notebook, question or practice URL.
      leaving = true;
      location.reload();
    } catch { /* The local server may be switching versions. Keep the page usable. */ }
    finally { pending = false; }
  }
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
  window.setInterval(check, 30000);
  void check();
}
watchLocalPreview();
