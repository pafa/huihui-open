import {beginLoading, loadStylesheet} from './loading.js';
import {fetchPrivate, tabHasUser} from './session-data.js';

const monthDay = new Intl.DateTimeFormat('zh-CN', {year:'numeric', month:'long', day:'numeric', timeZone:'UTC'});
const stylesheet = new URL('./changelog.css', import.meta.url);
const version = stylesheet.pathname.match(/^\/assets\/([a-f\d]{64})\//)?.[1];
const storageKey = 'huihui.changelog';

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function releaseList(feed) {
  if (!Array.isArray(feed?.releases)) throw new Error('无法读取版本记录。');
  const releases = feed.releases.map(({version, date, changes}) => {
    if (typeof version !== 'string' || !(date == null || /^\d{4}-\d{2}-\d{2}$/.test(date)) ||
        !Array.isArray(changes) || !changes.every(text => typeof text === 'string')) throw new Error('版本记录格式有误。');
    return {version, date:date ?? null, changes};
  });
  return {candidate:feed.candidate ?? null, releases};
}

// Use a complete first sentence as the title without repeating it in the body.
export function releaseCopy(changes) {
  const [first = '日常维护更新。', ...more] = changes;
  const split = first.search(/[。！？]/);
  if (split < 0) return {title:first, details:more};
  return {
    title:first.slice(0, split + 1),
    details:[first.slice(split + 1).trim(), ...more].filter(Boolean)
  };
}

export function releaseGroups(releases) {
  const months = new Map();
  for (const release of releases.slice(1)) {
    const month = release.date?.slice(0,7) || '未标日期';
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(release);
  }
  return {latest:releases[0], months};
}

function showRelease({version, date, changes}, candidate) {
  const section = element('section');
  section.dataset.version = version;
  const stamp = date ? element('time', monthDay.format(new Date(date + 'T00:00:00Z'))) : element('span', '发布日期待定');
  if (date) stamp.dateTime = date;
  const meta = element('div', '', 'changes-date');
  meta.append(stamp, ' · 版本 ' + version);
  if (candidate) meta.append(' · 发布候选');
  const {title, details} = releaseCopy(changes);
  section.append(element('h2', title), meta);
  for (const text of details) section.append(element('p', text));
  return section;
}

function placeholder() {
  const row = element('section', '', 'changes-placeholder');
  row.setAttribute('aria-hidden', 'true');
  const lines = element('div');
  lines.append(element('span', '', 'loading-line'), element('span', '', 'loading-line'), element('span', '', 'loading-line'));
  row.append(element('span', '', 'loading-line'), lines);
  return row;
}

export function createChangelog(panel, session, goBack, isCurrent) {
  const back = element('button', '返回学习', 'changes-back');
  back.type = 'button';
  back.addEventListener('click', goBack);
  const title = element('h1', '更新日志');
  title.id = 'changelog-title';
  title.tabIndex = -1;
  const list = element('div', '', 'changes-list');
  const status = element('p', '', 'changes-status');
  status.setAttribute('role','status');
  const retry = element('button', '重试', 'changes-retry');
  retry.type = 'button';
  retry.hidden = true;
  retry.addEventListener('click', () => load());
  const header = element('header', '', 'changes-heading');
  const tools = element('div', '', 'changes-feedback');
  tools.append(status, retry);
  header.append(title, tools);
  panel.replaceChildren(back, header, list);
  let ready = false, showing = false, rendered = null, request, finish, revealPage;
  // Store only the authenticated release feed, scoped to this tab's login and immutable build.
  const scope = [session.userId, session.draftCycle, version].join('/');
  let cache = null;
  if (version) {
    try {
      const stored = JSON.parse(sessionStorage.getItem(storageKey));
      if (stored?.scope === scope) cache = releaseList(stored.feed);
    } catch { /* Storage can be unavailable. The in-memory copy still works. */ }
  }
  function render(feed) {
    const signature = JSON.stringify(feed);
    if (signature === rendered) return;
    const expanded = new Set(Array.from(list.querySelectorAll('details[open]'), group => group.dataset.month));
    const focusedMonth = document.activeElement?.closest('.changes-list details')?.dataset.month;
    const top = document.getElementById('mobile-bar').getBoundingClientRect().bottom;
    const reading = !panel.hidden && list.getBoundingClientRect().top < top ?
      [...list.querySelectorAll('[data-version]')].find(row => !row.closest('details:not([open])') && row.getBoundingClientRect().bottom > top) : null;
    const readingTop = reading && reading.getBoundingClientRect().top;
    const {latest, months} = releaseGroups(feed.releases);
    const release = item => showRelease(item, item.version === feed.candidate);
    list.replaceChildren(latest ? release(latest) : element('p','暂无更新记录。'));
    for (const [month, items] of months) {
      const group = element('details');
      group.dataset.month = month;
      group.open = expanded.has(month) || items.some(item => item.version === reading?.dataset.version);
      const label = month.replace(/^(\d{4})-0?(\d+)$/, '$1 年 $2 月');
      const summary = element('summary', label);
      summary.append(element('span',items.length + ' 次更新'));
      group.append(summary, ...items.map(release));
      list.append(group);
      if (month === focusedMonth) summary.focus({preventScroll:true});
    }
    if (reading) {
      const anchor = list.querySelector('[data-version="' + CSS.escape(reading.dataset.version) + '"]');
      const difference = anchor ? anchor.getBoundingClientRect().top - readingTop : 0;
      if (Math.abs(difference) > 1) window.scrollBy(0,difference);
    }
    rendered = signature;
  }
  function forget() {
    cache = rendered = null;
    list.replaceChildren();
    try {
      if (JSON.parse(sessionStorage.getItem(storageKey))?.scope === scope) sessionStorage.removeItem(storageKey);
    } catch {}
  }
  function cancel() {
    request?.abort();
    request = null;
    finish?.();
    finish = null;
  }
  function current(controller) {
    return showing && request === controller && !controller.signal.aborted && isCurrent() && tabHasUser(session.userId);
  }
  function warmStyles() {
    return loadStylesheet(stylesheet).then(() => { ready = true; });
  }
  // Start only after authentication. Reopening the page reuses the loaded stylesheet.
  void warmStyles().catch(() => {});
  async function load() {
    cancel();
    const controller = new AbortController();
    request = controller;
    retry.hidden = true;
    status.textContent = '';
    if (cache) render(cache);
    else {
      list.replaceChildren();
      finish = beginLoading(list, {
        placeholder:() => list.replaceChildren(placeholder(), placeholder()),
        status, message:'正在读取版本记录…'
      });
    }
    // The stylesheet and authenticated feed can travel together. A slow feed never delays the page heading.
    const styles = ready ? Promise.resolve() : warmStyles();
    void styles.then(() => { if (current(controller)) revealPage(); }, () => {});
    try {
      const [response] = await Promise.all([fetchPrivate('/api/changelog', {
        headers:{'X-Notebook-User':session.userId}, cache:'no-store', signal:controller.signal
      }).then(response => {
        if (current(controller) && (response.status === 401 || response.status === 403)) forget();
        if (!response.ok) throw new Error();
        return response.json();
      }), styles]);
      if (!current(controller)) return;
      const feed = releaseList(response);
      render(feed);
      cache = feed;
      if (version) {
        try { sessionStorage.setItem(storageKey, JSON.stringify({scope, feed})); } catch {}
      }
      finish?.({reveal:true});
    } catch {
      if (!current(controller)) return;
      finish?.();
      if (!cache) list.replaceChildren();
      revealPage();
      status.textContent = cache ? '暂时无法检查新的更新记录。' : '暂时无法读取更新日志。';
      retry.hidden = false;
    }
  }
  return {
    open(onReady) {
      if (showing) return;
      showing = true;
      revealPage = onReady;
      if (ready) onReady();
      void load();
    },
    close() {
      showing = false;
      cancel();
      retry.hidden = true;
      status.textContent = '';
      if (!cache) list.replaceChildren();
    }
  };
}
