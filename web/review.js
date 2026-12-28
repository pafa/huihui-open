import {questionBody} from './question-body.js';
import {sourceName,transcriptionLabel} from './question-source.js';
import { notebookParts, notebookTitleText, questionTitle, readingExcerpt, targetBlank } from './question-title.js';
import { examples } from './examples.js';
import { loadModule } from './loading.js';
import { recycleBinLink, reviewInsightsButton, reviewSearchField } from './ui-controls.js';
import { reviewPicker } from './review-picker.js';
import { collectionDay, periods, periodStart, inPeriod, missingTag, tagValues,
  reviewScope, tagRanking, weeklyActivity, reviewRound, learningSummary, learningOutcome, outcomeLabels } from './review-insights.js';

const { renderAnswer, renderTitleInline } = await loadModule(new URL('./render.js',import.meta.url));

const icon = name => `<svg class="icon" aria-hidden="true"><use href="#${name}"/></svg>`;
const labels = {all: '全部', learning: '还不会', familiar: '已熟悉'};
const shortDate = new Intl.DateTimeFormat('zh-CN', {month: 'numeric', day: 'numeric'});
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => (
  {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[char]
));
const pictureCount = item => item.imageIds?.length || Number(Boolean(item.imageId));
const facets = {subject: '学科', stage: '学段', grade: '年级', track: '题目类型', topics: '知识点'};
const sortChoices = {recent:'最近提问', oldest:'最早提问'};
const resultBatch = 40;
const exampleFor = item => !pictureCount(item) && examples.find(example => example.question === item.question);
const stemFor = item => questionBody((item.batchSource ? item.question : item.recognizedQuestion || item.question) || '', item.batchSource?.number);
const previews = new WeakMap();

function previewTitle(item, raw = notebookTitleText(item), canOpen = true) {
  const saved = previews.get(item);
  if (saved?.raw === raw && saved.canOpen === canOpen) return saved.html;
  const number = item.batchSource?.number;
  const excerpt = readingExcerpt(raw, number);
  const focus = targetBlank(raw, number) ? number : undefined;
  const html = questionTitle(excerpt, text => renderTitleInline(text, focus) +
    (canOpen && (excerpt !== raw || (text.endsWith('…') && text !== raw.trim())) ? '<span class="rv-read-more">查看全文</span>' : ''));
  previews.set(item, {raw, html, canOpen});
  return html;
}
function activityChart(days) {
  const peak = Math.max(1, ...days.map(day => Math.max(day.questions, day.practice)));
  const bars = days.map((day, i) => {
    const date = shortDate.format(day.date);
    const description = `${date}，提问 ${day.questions} 道，提交作答 ${day.practice} 次`;
    return `<li aria-label="${description}" title="${description}"><div class="rv-bars" aria-hidden="true">
      <i style="height:${100 * day.questions / peak}%"></i><i style="height:${100 * day.practice / peak}%"></i>
      </div><span>${i === 6 ? '今天' : date}</span><small>${day.questions} / ${day.practice}</small></li>`;
  }).join('');
  return `<section class="rv-activity" aria-label="近七天学习趋势"><div class="rv-section-head">
    <h2>全本 · 近 7 天</h2><span class="rv-key"><i></i>提问 <i></i>提交</span></div>
    <ol class="rv-chart">${bars}</ol></section>`;
}

const fullDate = new Intl.DateTimeFormat('zh-CN', {year:'numeric', month:'numeric', day:'numeric'});
const percent = new Intl.NumberFormat('zh-CN', {style:'percent', maximumFractionDigits:1});

function percentLabel(n, total) {
  if (!total) return '—';
  return n > 0 && n / total < .001 ? '低于 0.1%' : percent.format(n / total);
}

function masteryChart(counts, filter) {
  const rows = ['learning','familiar'].map(key => {
    const n = counts[key], share = counts.all ? n / counts.all : 0;
    return `<button type="button" class="rv-mastery-row ${key}" data-chart-filter="${key}" aria-pressed="${key === filter}">
      <span>${labels[key]}</span><span class="rv-mastery-track" aria-hidden="true"><i style="width:${share * 100}%"></i></span>
      <span>${n} 道</span><small>${percentLabel(n, counts.all)}</small></button>`;
  }).join('');
  return `<section class="rv-mastery-chart" aria-label="掌握分布"><div class="rv-chart-heading"><h2>掌握分布</h2>
    <button type="button" data-chart-filter="all" aria-pressed="${filter === 'all'}">共 ${counts.all} 道</button></div>${rows}</section>`;
}

function rankButtons(ranking, group, selected, more, fieldLabel) {
  const {rows, missing} = ranking;
  const attr = group === 'usual' ? 'data-rank' : 'data-weak';
  const shown = more ? rows : rows.slice(0,4);
  const buttons = shown.map(([tag,n]) => `<button type="button" class="rv-rank-row" ${attr}="${esc(tag)}" aria-pressed="${selected === tag}">
    <span>${esc(tag)}</span><i class="rv-rank-track" aria-hidden="true"><i style="width:${100*n/rows[0][1]}%"></i></i><small>${n} 道</small></button>`).join('');
  const emptyText = missing ? `这组题尚未标注${fieldLabel}。`
    : group === 'weak' ? '当前范围没有标为还不会的题目。' : '当前范围没有题目。';
  const none = rows.length ? '' : `<p class="rv-insight-note">${emptyText}</p>`;
  const uncategorized = missing ? `<button type="button" class="rv-rank-link" ${attr}="${missingTag}" aria-pressed="${selected === missingTag}">未标注 ${missing} 道</button>` : '';
  const toggle = rows.length > 4 ? `<button type="button" class="rv-rank-link" data-more-ranks="${group}" aria-expanded="${more}">${more ? '收起' : '查看全部 ' + rows.length + ' 项'}</button>` : '';
  return buttons + none + `<div class="rv-rank-foot">${uncategorized}${toggle}</div>`;
}

function reviewPrompt(count) {
  return `<button type="button" class="rv-next" data-next-review title="复习错题本里全部还不会的原题" ${count ? '' : 'disabled'}>复习全部 ${count} 题</button>`;
}

function recapCard(item, index, hidden, part) {
  const id = esc(item.id);
  const topics = tagValues(item.classification, 'topics');
  const images = pictureCount(item);
  const source=item.batchSource;
  const stem = stemFor(item);
  const solve = item.events.find(event => event.mode === 'solve' && event.reply)?.reply;
  const turns = item.events.filter(event => ['followup','practice','grade'].includes(event.mode));
  const note = typeof item.classification?.studyNote === 'string' && item.classification.studyNote.trim();
  const counts = [['followup','次追问'],['practice','道练习'],['grade','次提交作答']]
    .map(([mode,unit]) => [turns.filter(e => e.mode === mode && !e.reveal).length,unit])
    .filter(([n]) => n).map(([n,unit]) => `${n} ${unit}`).join(' · ');
  const header = `<li class="rv-recap-item" data-recap-item="${id}"><article>
    <header class="rv-recap-meta"><h2 tabindex="-1">第 ${index + 1} 题</h2><span>${esc([item.classification?.subject,part?.label,shortDate.format(item.created)].filter(x => x && x !== '不确定').join(' · '))}</span>
      <button type="button" class="rv-mastery-toggle" data-mastery="${id}" aria-pressed="${Boolean(item.known)}"
        aria-label="${item.known ? '已标熟，撤销标熟' : '还不会，标为已熟悉'}">${item.known ? '已标熟 · 撤销' : '标为已熟悉'}</button></header>`;
  if (item.known) return header + '</article></li>';
  return `${header}
    ${source ? `${stem ? `<div class="study-prose rv-original">${renderAnswer(stem, false, {number:source.number})}</div>` : ''}
      <p class="study-caption">${esc(sourceName(source))}${source.sourcePages?.length ? '' : ' · ' + esc(transcriptionLabel(source))}</p>
      <details data-source-fold="${id}" data-recap-fold="origin-${id}"><summary>题干原图</summary><section class="source-panel" aria-label="原题图片" data-recap-source="${id}"></section></details>` : `${images && item.recognizedQuestion ? '<p class="study-caption">题图识别文字</p>' : ''}${stem ? `<div class="study-prose rv-original">${renderAnswer(stem)}</div>` : ''}
    ${item.recognizedQuestion && item.question ? `<p class="study-caption">提问时的补充</p><div class="study-prose">${renderAnswer(item.question)}</div>` : ''}
    ${images ? `<details class="study-picture" data-recap-fold="picture-${id}" data-recap-picture="${id}"><summary>查看原图（${images} 张）</summary><div class="picture-content"></div></details>` : ''}`}
    ${note || topics.length ? `<details class="rv-recap-notes" data-recap-fold="notes-${id}" ${hidden ? '' : 'open'}>
      <summary>复习要点</summary>${topics.length ? `<p class="rv-topics">${esc(topics.join(' · '))}</p>` : ''}
      ${note ? `<div class="study-prose">${renderAnswer(note)}</div>` : ''}</details>` : ''}
    ${learningOutcome(item, Date.now()).due ? '<p class="study-caption">值得再试 · 遮住讲解，先独立做一次。</p>' : ''}
    ${source?.corrected ? `<p class="study-caption">已订正 · <a href="#${source.kind === 'exam' ? 'exam' : 'homework'}/${encodeURIComponent(source.id)}">查看订正记录</a></p>` : ''}
    <div class="rv-recap-links">
      ${solve ? `<details data-recap-fold="solution-${id}" data-recap-solution><summary>原题讲解</summary><div class="study-prose"></div></details>` : '<p class="study-caption">原题讲解尚未保存。</p>'}
      ${turns.length ? `<details class="rv-recap-history" data-recap-fold="history-${id}"><summary>学习记录</summary>${counts ? `<p class="study-caption">${counts}</p>` : ''}<ol></ol></details>` : ''}
      <button type="button" class="study-quiet rv-chat-link" data-open="${id}"><span><span class="sr-only">打开</span>原题对话</span>${icon('arrow-right')}</button>
    </div>
    </article></li>`;
}

function savedExplanation(reply, graded = false) {
  return renderAnswer([reply.answer, ...(reply.steps || []), reply.tip].filter(Boolean).join('\n\n'), false, {graded});
}

function loadRecapFold(fold, item) {
  if (!fold.open || fold.lastElementChild.hasChildNodes()) return;
  if (fold.hasAttribute('data-recap-solution')) {
    const solve = item.events.find(e => e.mode === 'solve' && e.reply);
    if (solve) fold.lastElementChild.innerHTML = savedExplanation(solve.reply, Boolean(item.batchSource));
    return;
  }
  fold.lastElementChild.innerHTML = item.events.filter(e => ['followup','practice','grade'].includes(e.mode)).map(e =>
    `<li><strong>${e.mode === 'practice' ? '练习题' : e.mode === 'followup' ? '追问' : e.reveal ? '查看参考解答' : '我的作答'}</strong>
      ${e.mode !== 'practice' && !e.reveal ? `<div class="study-prose">${renderAnswer(e.label || e.message || '')}</div>` : ''}
      ${e.reply ? `<div class="study-prose">${savedExplanation(e.reply)}</div>` : '<span class="study-caption">尚无回复</span>'}</li>`
  ).join('');
}

const removalTime = new Intl.DateTimeFormat('zh-CN', {
  year:'numeric', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
});

function renderTrashPage(panel, entries, error, reload, restoreRecord) {
  const fresh = !panel.querySelector('[data-trash-page]');
  if (fresh) panel.innerHTML = `<div class="study-wrap rv-trash-page" data-trash-page>
    <div class="study-heading"><h1 tabindex="-1">回收站</h1><a href="#book" class="rv-back">返回错题本</a></div>
    <p class="rv-trash-status" role="status"></p>
    <button type="button" class="rv-retry" data-retry-trash hidden>重新加载</button>
    <ul class="rv-trash-list" aria-label="已移入回收站的记录"></ul></div>`;
  const page = panel.firstElementChild;
  const list = page.querySelector('ul'), status = page.querySelector('[role="status"]');
  const retry = page.querySelector('[data-retry-trash]');
  const rows = new Map([...list.children].map(row => [row.dataset.rowId, row]));
  entries.forEach((item, index) => {
    let row = rows.get(item.id);
    rows.delete(item.id);
    if (!row) {
      row = document.createElement('li');
      row.dataset.rowId = item.id;
      row.innerHTML = `<div><strong id="trash-${esc(item.id)}"></strong><small></small></div>
          <button type="button" class="rv-restore" data-restore="${esc(item.id)}" aria-describedby="trash-${esc(item.id)}">还原</button>`;
    }
    const subject = tagValues(item, 'subject')[0] || '待分类';
    const label = item.notebookKind === 'chat' ? '学习对话' : subject;
    const photoCount = item.imageCount ? ` · ${item.imageCount} 张题图` : '';
    const removed = new Date(item.deletedAt);
    row.querySelector('strong').innerHTML = previewTitle(item, undefined, false);
    row.querySelector('small').innerHTML = `${esc(label)}${esc(photoCount)} · <time datetime="${removed.toISOString()}">${removalTime.format(removed)}</time> 移入`;
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
  });
  for (const row of rows.values()) row.remove();
  if (error || !status.querySelector('a')) {
    status.textContent = error || (entries.length ? '还原后可以接着查看原来的对话。' : '回收站是空的。移入的题目可以在这里还原。');
  }
  retry.hidden = !error;
  if (!fresh) return;
  page.querySelector('h1').focus({preventScroll:true});
  retry.addEventListener('click', async () => {
    retry.disabled = true;
    try { await reload(); } finally { retry.disabled = false; }
  });
  list.addEventListener('click', async event => {
    const button = event.target.closest('[data-restore]');
    if (!button || button.disabled) return;
    button.disabled = true;
    button.textContent = '还原中…';
    const row = button.closest('li');
    const id = button.dataset.restore;
    try {
      await restoreRecord(id);
      if (!page.isConnected) return;
      const restoreFocus = document.activeElement === button || document.activeElement === document.body;
      row.remove();
      const link = document.createElement('a');
      link.href = '#q/' + encodeURIComponent(id);
      link.textContent = '打开原对话';
      status.replaceChildren(list.children.length ? '已还原。' : '已还原，回收站是空的。', link);
      if (restoreFocus) link.focus({preventScroll:true});
    } catch (error) {
      if (!page.isConnected) return;
      status.textContent = error.message || '还原未完成，请重试。';
      button.disabled = false;
      button.textContent = '还原';
    }
  });
}

export function createReview({getRecords, getPendingCount, openRecord, reloadTrash, restoreRecord, setKnown, askNew, getWarning, onFilterChange,
  openRecap, closeRecap, onReviewViewed, attachPictures, mountSource, loadRecord}, saved = {}) {
  let outcome = Object.hasOwn(outcomeLabels, saved.outcome) ? saved.outcome : null;
  let filter = Object.hasOwn(labels, saved.filter) ? saved.filter : 'all';
  let order = Object.hasOwn(sortChoices, saved.order) ? saved.order : 'recent';
  let query = typeof saved.query === 'string' ? saved.query : '';
  let period = Object.hasOwn(periods, saved.period) ? saved.period : 'all';
  let dimension = Object.hasOwn(facets, saved.dimension) ? saved.dimension : 'subject';
  let insightsOpen = saved.insightsOpen === true, fullStats = false;
  let roundIds, hideNotes = false;
  let resumeId = typeof saved.resumeId === 'string' ? saved.resumeId : '';
  let positionObserver, lastVisit, cardObserver, revealCard;
  const selectedTags = new Map(Object.entries(saved.tags || {}).filter(([key,tag]) => Object.hasOwn(facets,key) && typeof tag === 'string' && tag));
  const moreRanks = new Set();
  const searchIndex = new WeakMap();
  let host, parts = new Map();
  let shown = Number.isSafeInteger(saved.shown) && saved.shown > 0 ? saved.shown : resultBatch;
  let list, more, observer, midnightRefresh, matches = [], lastMarkup = '';
  const filterKey = () => JSON.stringify([outcome, filter, order, query, period, [...selectedTags]]);
  let previousFilters = filterKey();

  function rememberFilters() {
    const key = filterKey();
    if (key !== previousFilters) shown = resultBatch;
    previousFilters = key;
    onFilterChange({outcome, filter, order, query, period, dimension, insightsOpen, tags:Object.fromEntries(selectedTags), shown, resumeId});
  }

  function categoryFilters(items, open) {
    const fields = [];
    for (const [key, label] of Object.entries(facets)) {
      const available = items.map(item => tagValues(item.classification, key));
      const values = [...new Set(available.flat())].sort((a,b) => a.localeCompare(b, 'zh-CN', {numeric:true}));
      if (available.some(tags => !tags.length)) values.push(missingTag);
      const active = selectedTags.get(key);
      if (active && !values.includes(active)) values.push(active);
      if (!values.length) continue;
      const options = values.map(value => `<option ${selectedTags.get(key) === value ? 'selected' : ''}>${esc(value)}</option>`).join('');
      fields.push(`<label>${label}<select data-facet="${key}" aria-label="${label}"><option value="">全部</option>${options}</select></label>`);
    }
    if (!fields.length) return '';
    return `<details class="rv-categories" ${open ? 'open' : ''}><summary aria-label="按分类筛选">${icon('filter-icon')}筛选<span data-active-tags></span></summary>
      <div class="rv-facets">${fields.join('')}<button type="button" data-clear-tags>清除分类筛选</button></div></details>`;
  }

  function row(item) {
    const id = esc(item.id);
    const subject = tagValues(item.classification, 'subject')[0] || exampleFor(item)?.subject;
    const topic = tagValues(item.classification, 'topics').find(value => value !== subject);
    const tags = [];
    if (subject) tags.push(`<span class="rv-tag rv-subject">${esc(subject)}</span>`);
    if (topic) tags.push(`<span class="rv-tag">${esc(topic)}</span>`);
    const day = collectionDay(item.created);
    if (day) tags.push(`<time datetime="${day.iso}" title="收录于 ${day.iso}">${day.label}</time>`);
    const part = parts.get(item.id);
    const masteryAction = item.known ? '已熟悉，标为还不会' : '还不会，标为已熟悉';
    return `<li data-record-row><div class="rv-row"><button type="button" class="rv-open" data-open="${id}">
      <strong>${part?.label ? `<span class="rv-part">${esc(part.label)}</span> ` : ''}${previewTitle(item, part?.title)}</strong>
      ${tags.length ? `<small class="rv-meta">${tags.join('<span aria-hidden="true"> · </span>')}</small>` : ''}</button>
      <button type="button" class="rv-state ${item.known ? 'is-known' : ''}" data-mastery="${id}" aria-pressed="${Boolean(item.known)}" aria-label="${masteryAction}" title="${masteryAction}">${item.known ? '已熟悉' : '还不会'}</button></div></li>`;
  }

  function resultScope(items, now) {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const dated = inPeriod(items, period, now);
    const searched = terms.length ? dated.filter(item => {
      let entry = searchIndex.get(item);
      if (!entry || entry.classification !== item.classification || entry.recognized !== item.recognizedQuestion || entry.question !== item.question) {
        const tags = Object.keys(facets).flatMap(key => tagValues(item.classification, key));
        const text = [stemFor(item), item.question, exampleFor(item)?.subject, item.batchSource?.title, ...tags].join(' ').toLocaleLowerCase();
        entry = {classification:item.classification, recognized:item.recognizedQuestion, question:item.question, text};
        searchIndex.set(item,entry);
      }
      return terms.every(term => entry.text.includes(term));
    }) : dated;
    const scope = reviewScope(searched, selectedTags, filter, order);
    if (outcome || (insightsOpen && fullStats)) {
      const stats = learningSummary(scope.tagged, now);
      const narrowed = outcome ? scope.tagged.filter(item => stats.groups[outcome].has(item.id)) : null;
      return {...(narrowed ? reviewScope(narrowed, [], filter, order) : scope), stats};
    }
    return scope;
  }

  function studyStats(items, scope, now) {
    const {tagged, counts, visible} = scope;
    const weak = tagRanking(tagged.filter(item => !item.known), 'topics');
    const scopeName = selectedTags.size || query.trim() || period !== 'all' ? '筛选范围' : '全本';
    const footer = `<div class="rv-summary-footer">${recycleBinLink}
      ${items.length ? `<button type="button" class="rv-see-results" data-see-results>查看当前 ${visible.length} 题${icon('arrow-right')}</button>` : ''}</div>`;
    if (!items.length) return `<p class="rv-insight-note">还没有收录的题目。</p>${footer}`;
    const expand = `<button type="button" class="rv-stats-toggle" data-full-stats aria-expanded="${fullStats}">${fullStats ? '收起图表' : '完整统计'}${icon('chevron-down')}</button>`;
    if (!fullStats) {
      const topics = weak.rows.slice(0,3).map(([tag,n]) =>
        `<button type="button" data-weak="${esc(tag)}" aria-label="查看${esc(tag)}还不会的 ${n} 题"><span>${esc(tag)}</span><small>${n} 题</small></button>`).join('');
      const share = counts.all ? counts.learning / counts.all : 0;
      return `<div class="rv-period-head"><h2>${scopeName} · ${counts.all} 题</h2>${expand}</div>
        <div class="rv-overview">
          <button type="button" data-chart-filter="learning">还不会 ${counts.learning} 题　${percentLabel(counts.learning,counts.all)}</button>
          <button type="button" data-chart-filter="familiar">已熟悉 ${counts.familiar} 题</button>
          <span class="rv-mastery-track" aria-hidden="true"><i style="width:${100 * share}%"></i></span>
        </div>
        ${topics ? `<div class="rv-priorities" role="group" aria-label="最需巩固的知识点">${topics}</div>` : ''}
        ${footer}`;
    }
    const start = periodStart(period, now);
    const range = start ? `${fullDate.format(start)} 至 ${fullDate.format(now)}` : '全部时间';
    const choices = Object.entries(periods).map(([key,label]) =>
      `<button type="button" data-period="${key}" aria-pressed="${key === period}">${label}</button>`).join('');
    const weekly = weeklyActivity(items,now);
    const {groups, right, graded, hinted, read, unknown} = scope.stats;
    const indicators = Object.entries(outcomeLabels).map(([key, label]) =>
      `<button type="button" data-outcome="${key}" aria-pressed="${outcome === key}" ${groups[key].size ? '' : 'disabled'}>${label} <strong>${groups[key].size}</strong></button>`).join('');
    return `<div class="rv-period-head"><h2>${scopeName} · ${counts.all} 题</h2>${expand}</div>
      <div role="group" aria-label="提问时间范围" class="rv-periods">${choices}</div>
      <p class="rv-insight-note">按收录日期筛选 · ${range}。点图查看对应原题。</p>
      ${masteryChart(counts,filter)}
      <section class="rv-mastery-chart" aria-label="学习进展">
        <div class="rv-chart-heading"><h2>学习进展</h2><span>按原题去重</span></div>
        <div class="rv-outcomes">${indicators}</div>
        <p class="rv-accuracy">同类题首次独立答对率　<strong>${graded ? percentLabel(right,graded) + '（' + right + ' / ' + graded + '）' : '暂无判定'}</strong></p>
        <details class="rv-method"><summary>统计说明 · 未判定 ${unknown} 道</summary>
          <p>每道同类题只看第一次提交。有明确判定且独立作答的共 ${graded} 道，提示后 ${hinted} 道、看解答后 ${read} 道和未判定的题均不计入答对率。</p>
          <p>同一原题关联的练习有两次或以上出错，计入重复出错。还不会的题中，最近一次答错、一天未尝试或答对后已过一周，会提示值得再试。</p>
        </details>
      </section>
      <div class="rv-rankings"><section aria-label="常问分类"><div class="rv-chart-heading"><h2>常问方向</h2>
        ${reviewPicker('dimension','常问分类维度',facets,dimension)}</div>
        ${rankButtons(tagRanking(visible,dimension),'usual',selectedTags.get(dimension),moreRanks.has('usual'),facets[dimension])}</section>
      <section aria-label="待巩固知识点"><div class="rv-chart-heading"><h2>待巩固知识点</h2><span>按还不会的题数</span></div>
        ${rankButtons(weak,'weak',filter === 'learning' ? selectedTags.get('topics') : null,moreRanks.has('weak'),'知识点')}</section></div>
      <div class="rv-weekly"><div class="rv-week-note"><h2>全本学习活动</h2><p>本周主动提问 ${weekly.questions} 道，作业收录 ${weekly.homework} 道，考卷收录 ${weekly.exam} 道。查看解答 ${weekly.views} 次，提交作答 ${weekly.practice} 次。</p></div>
        ${activityChart(weekly.days)}</div>
      ${footer}`;
  }

  function focusedControl() {
    const element = document.activeElement;
    if (!host?.contains(element)) return null;
    const attr = element.getAttributeNames().find(name => name.startsWith('data-') && !['data-slot','data-variant','data-size'].includes(name));
    const selector = attr ? `[${attr}="${CSS.escape(element.getAttribute(attr))}"]` : element.matches('.rv-categories summary') ? '.rv-categories summary' : '';
    if (!selector) return null;
    return {element, selector, selection:element.hasAttribute('data-review-search') ? [element.selectionStart,element.selectionEnd] : null};
  }

  function restoreControl(focus) {
    if (!focus || focus.element.isConnected) return;
    const replacement = host.querySelector(focus.selector);
    if (!replacement) return;
    replacement.focus({preventScroll:true});
    if (focus.selection) replacement.setSelectionRange(...focus.selection);
  }

  function showMore(moveFocus = false) {
    if (!list?.isConnected || host.hidden || shown >= matches.length) return;
    const start = shown;
    shown += resultBatch;
    const html = matches.slice(start, shown).map(row).join('');
    list.insertAdjacentHTML('beforeend', html);
    lastMarkup += html;
    more.hidden = shown >= matches.length;
    rememberFilters();
    if (moveFocus) list.children[start]?.querySelector('button')?.focus();
  }

  function showResults(items = getRecords()) {
    const focus = focusedControl(), now = new Date(), scope = resultScope(items,now);
    const {visible,counts} = scope;
    const panel = host.querySelector('#rv-statistics');
    panel.hidden = !insightsOpen;
    if (insightsOpen) panel.innerHTML = studyStats(items,scope,now);
    else if (panel.childNodes.length) panel.replaceChildren();
    const queue = host.querySelector('[data-queue]');
    queue.innerHTML = reviewPrompt(items.reduce((n,item) => n + Number(!item.known),0));
    queue.hidden = false;
    clearTimeout(midnightRefresh);
    if (!items.length) { restoreControl(focus); return; }
    const currentList = list, midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    midnightRefresh = setTimeout(() => {
      if (currentList.isConnected && !host.hidden) showResults();
    }, midnight - now);
    matches = visible;
    const html = visible.length ? matches.slice(0, shown).map(row).join('') : '<li class="rv-no-match">没有符合条件的题目。</li>';
    if (lastMarkup !== html) { list.innerHTML = html; lastMarkup = html; }
    more.hidden = shown >= visible.length;
    for (const button of host.querySelectorAll('[data-filter]')) {
      button.querySelector('small').textContent = counts[button.dataset.filter];
      button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    }
    for (const select of host.querySelectorAll('[data-facet]')) select.value = selectedTags.get(select.dataset.facet) || '';
    const active = host.querySelector('[data-active-tags]');
    if (active) {
      active.textContent = selectedTags.size ? String(selectedTags.size) : '';
      active.title = [...selectedTags.values()].join(' · ');
      active.parentElement.setAttribute('aria-label', active.title ? '按分类筛选，已选' + active.title : '按分类筛选');
      host.querySelector('[data-clear-tags]').hidden = !selectedTags.size;
    }
    const description = [outcomeLabels[outcome],
      period === 'all' ? '' : periods[period], filter === 'all' ? '' : labels[filter],
      ...[...selectedTags].map(([key,value]) => facets[key] + '：' + value),
      query.trim() ? '搜索「' + query.trim() + '」' : ''
    ].filter(Boolean);
    const applied = host.querySelector('.rv-applied');
    applied.hidden = !description.length;
    applied.querySelector('[role=status]').textContent = `${visible.length} 道题 · ` + description.join('、');
    restoreControl(focus);
  }

  function group() {
    const round = reviewRound(getRecords(), roundIds);
    if (!roundIds && round.length) {
      roundIds = round.map(item => item.id);
      lastVisit = resumeId;
    }
    return round;
  }

  function goToQuestion(id) {
    const card = host.querySelector(`[data-recap-item="${CSS.escape(id)}"]`);
    if (!card) return;
    if (revealCard) {
      // Resolve nearby placeholders before scrolling so a jump near the end
      // stays visible when the observer measures the preceding cards.
      let before = card.previousElementSibling, after = card.nextElementSibling;
      for (let i=0; i<16; i++) {
        revealCard(before);
        revealCard(after);
        before = before?.previousElementSibling;
        after = after?.nextElementSibling;
      }
      revealCard(card);
    }
    card.querySelector('h2').focus({preventScroll:true});
    card.scrollIntoView({block:'start'});
    host.querySelector('[data-recap-jump]').value = id;
    resumeId = id;
    rememberFilters();
  }

  function trackPosition() {
    const jump = host.querySelector('[data-recap-jump]');
    if (!jump || !('IntersectionObserver' in window)) return;
    const visible = new Set();
    positionObserver = new IntersectionObserver(entries => {
      if (!jump.isConnected || host.hidden || document.hidden) return;
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRect.height) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      // A short final question may not reach the top of the screen after a jump.
      const target = document.activeElement?.closest('[data-recap-item]');
      const first = visible.has(target) ? target : [...visible].sort((a,b) => a.offsetTop - b.offsetTop)[0];
      if (!first) return;
      const id = first.dataset.recapItem;
      jump.value = id;
      // Never lose the last bookmark just because a new round opened at the top.
      if (first.previousElementSibling && !first.querySelector('[data-mastery][aria-pressed=true]') && resumeId !== id) {
        resumeId = id;
        rememberFilters();
      }
    }, {rootMargin:'-132px 0px 0px 0px'});
    for (const card of host.querySelectorAll('[data-recap-item]')) positionObserver.observe(card);
  }

  function render(book, recap = null) {
    host = book;
    clearTimeout(midnightRefresh);
    observer?.disconnect();
    positionObserver?.disconnect();
    cardObserver?.disconnect();
    revealCard = null;
    list = more = observer = null;
    lastMarkup = '';
    matches = [];
    if (recap !== null) {
      const focus = focusedControl();
      const wasRecap = Boolean(host.querySelector('[data-recap-heading]'));
      const priorSources=new Map([...host.querySelectorAll('[data-recap-source]')].filter(el=>el.children.length).map(el=>[el.dataset.recapSource,el]));
      const expanded = new Set([...host.querySelectorAll('[data-recap-fold][open]')].map(el => el.dataset.recapFold));
      const closedNotes = new Set([...host.querySelectorAll('.rv-recap-notes:not([open])')].map(el => el.dataset.recapFold));
      const left = recap.filter(item => !item.known).length;
      const resume = recap.findIndex(item => item.id === lastVisit && !item.known);
      const parts = notebookParts(getRecords());
      const lazy = recap.length > 60 && typeof IntersectionObserver === 'function';
      const anchor = focus?.element.closest('[data-recap-item]')?.dataset.recapItem;
      const anchorIndex = recap.findIndex(item => item.id === anchor);
      const rowMarkup = (item,i) => lazy && i >= 10 && Math.abs(i-anchorIndex) > 4 && Math.abs(i-resume) > 4
        ? `<li class="rv-recap-item rv-await-card" data-recap-item="${esc(item.id)}" data-index="${i}" aria-posinset="${i+1}" aria-setsize="${recap.length}"></li>`
        : recapCard(item,i,hideNotes,parts.get(item.id));
      host.innerHTML = `<section class="study-wrap rv-book rv-recap">
        <div class="study-heading"><h1 tabindex="-1" data-recap-heading>原题复习</h1>
          <span class="study-caption" role="status">还不会 ${left} 题</span></div>
        <nav class="rv-recap-actions" aria-label="复习操作">
          <button type="button" class="study-quiet" data-back-to-book>${icon('book-icon')} 错题本</button>
          ${recap.length ? `<select data-recap-jump aria-label="跳到原题">
          ${recap.map((item,index) => `<option value="${esc(item.id)}">第 ${index+1} / ${recap.length} 题</option>`).join('')}
          </select>
          <button type="button" class="study-quiet" data-hide-notes aria-pressed="${hideNotes}">${hideNotes ? '展开要点' : '先自己想'}</button>` : ''}
        </nav>
        ${resume > 0 ? `<button class="study-quiet rv-resume" type="button" data-resume="${esc(lastVisit)}">回到上次的第 ${resume+1} 题${icon('arrow-right')}</button>` : ''}
        <div class="save-errors">${getWarning?.() || ''}</div>
        ${recap.length ? `<ol class="rv-recap-list">${recap.map(rowMarkup).join('')}</ol>` : '<p>当前没有需要复习的原题。</p>'}</section>`;
      trackPosition();
      if (onReviewViewed && typeof IntersectionObserver === 'function') {
        observer = new IntersectionObserver(entries => {
          if (document.hidden || host.hidden) return;
          for (const entry of entries) {
            if (!entry.isIntersecting || !entry.target.isConnected || !entry.intersectionRect.height) continue;
            onReviewViewed(entry.target.closest('[data-recap-item]').dataset.recapItem);
            observer?.unobserve(entry.target);
          }
        });
        for (const heading of host.querySelectorAll('[data-recap-item] h2')) observer.observe(heading);
      }
      const itemsById = new Map(recap.map(item => [item.id, item]));
      const bindFolds = container => {
        for (const fold of container.querySelectorAll('[data-recap-fold]')) {
          const item = itemsById.get(fold.closest('[data-recap-item]').dataset.recapItem);
          if (fold.hasAttribute('data-source-fold')) {
            const slot=fold.querySelector('[data-recap-source]');
            const previous=priorSources.get(item.id);
            if(previous) slot.replaceWith(previous);
            const load=()=>{if(fold.open && !previous && !slot.children.length) mountSource(slot,item);};
            fold.addEventListener('toggle',load);
            fold.open=expanded.has(fold.dataset.recapFold) || (!wasRecap && item===recap[0]);
            load();
          } else if (fold.dataset.recapPicture) {
            const ids = item.imageIds?.length ? item.imageIds : [item.imageId];
            const showOriginal = !wasRecap && !item.recognizedQuestion && !item.question;
            attachPictures(fold, ids, expanded.has(fold.dataset.recapFold) || showOriginal);
          } else if (fold.classList.contains('rv-recap-notes')) {
            if (closedNotes.has(fold.dataset.recapFold)) fold.open = false;
            if (expanded.has(fold.dataset.recapFold)) fold.open = true;
          } else {
            const fill = async () => {
              if (!fold.open || fold.dataset.loading || fold.dataset.filled) return;
              if (!item.summaryOnly) return loadRecapFold(fold, item);
              fold.dataset.loading = 'true';
              const status = fold.lastElementChild;
              status.textContent = '正在读取…';
              try {
                const full = await loadRecord(item);
                status.replaceChildren();
                if (fold.isConnected && fold.open && full) { loadRecapFold(fold, full); fold.dataset.filled = 'true'; }
              } catch { status.textContent = '暂时无法读取，重新展开可重试。'; }
              finally { delete fold.dataset.loading; }
            };
            fold.addEventListener('toggle', fill);
            fold.open = expanded.has(fold.dataset.recapFold);
            void fill();
          }
        }
      };
      bindFolds(host);
      if (lazy) {
        const template = document.createElement('template');
        revealCard = card => {
          if (!card?.isConnected || !card.hasAttribute('data-index')) return;
          cardObserver.unobserve(card);
          const i = Number(card.dataset.index), item = recap[i];
          template.innerHTML = recapCard(item,i,hideNotes,parts.get(item.id));
          card.replaceChildren(...template.content.firstElementChild.childNodes);
          card.classList.remove('rv-await-card');
          delete card.dataset.index;
          bindFolds(card);
          observer?.observe(card.querySelector('h2'));
        };
        cardObserver = new IntersectionObserver(entries => {
          for (const entry of entries) if (entry.isIntersecting) revealCard?.(entry.target);
        }, {rootMargin:'1400px 0px'});
        for (const card of host.querySelectorAll('.rv-await-card')) cardObserver.observe(card);
      }
      host.oninput = null;
      host.onchange = event => {
        if (event.target.hasAttribute('data-recap-jump')) goToQuestion(event.target.value);
      };
      host.onclick = click;
      if (!wasRecap) host.querySelector('[data-recap-heading]').focus({preventScroll:true});
      else restoreControl(focus);
      return;
    }
    roundIds = null;
    const items = [...getRecords()], focus = focusedControl();
    parts = notebookParts(items);
    const pendingCount = items.length ? 0 : getPendingCount();
    const expanded = host.querySelector('.rv-categories')?.open ?? false;
    host.innerHTML = `<div class="study-wrap study-book rv-book"><div class="study-heading"><h1>我的错题本</h1>
      <div class="rv-heading-actions"><span data-queue hidden></span>${reviewInsightsButton(insightsOpen)}</div></div><div class="save-errors">${getWarning?.() || ''}</div>
      <section class="rv-summary" id="rv-statistics" aria-label="学习统计" hidden></section>
      ${items.length ? `<div class="rv-controls">${reviewSearchField()}
      ${reviewPicker('order','题目排序',sortChoices,order)}</div>
      <div class="rv-filter-bar"><nav class="study-filters" aria-label="错题范围">${Object.entries(labels).map(([key,name]) =>
        `<button data-filter="${key}" type="button">${name} <small></small></button>`).join('')}</nav>
      ${categoryFilters(items,expanded)}</div>
      <div class="rv-applied" hidden><span role="status"></span><button type="button" data-reset-review>重置筛选</button></div>
      <ul id="rv-results" class="rv-list" aria-label="题目列表" tabindex="-1" data-results></ul>
      <button type="button" class="study-quiet" data-more-results aria-controls="rv-results" hidden>显示更多题目</button>` :
        pendingCount ? `<div class="study-empty" role="status">${icon('book-icon')}<h2>正在整理提问</h2><p>还有 ${pendingCount} 段提问正在判断，确认的题目会出现在这里。</p></div>` :
        `<div class="study-empty">${icon('book-icon')}<h2>问过的具体题目，会收在这里</h2>
        <p>下次回来，可以接着问，也可以练一道同类题。</p><button type="button" class="study-primary" data-ask-new>问第一道题${icon('arrow-right')}</button></div>`}</div>`;
    const search = host.querySelector('[data-review-search]');
    if (search) search.value = query;
    list = host.querySelector('[data-results]');
    more = host.querySelector('[data-more-results]');
    showResults(items);
    if (more && 'IntersectionObserver' in window) {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.target === more && entry.isIntersecting) && document.activeElement !== more) showMore();
      }, {rootMargin:'160px'});
      observer.observe(more);
    }
    restoreControl(focus);
    // Rebinding these properties replaces handlers when a different account opens the same panel.
    host.oninput = event => {
      if (event.target.hasAttribute('data-review-search')) {
        query = event.target.value; rememberFilters(); showResults();
      }
    };
    host.onchange = event => {
      if (event.target.dataset.facet) {
        const key = event.target.dataset.facet;
        if (event.target.value) selectedTags.set(key,event.target.value);
        else selectedTags.delete(key);
        rememberFilters(); showResults();
      }
    };
    host.onclick = click;
  }

  function showMatches() {
    insightsOpen = fullStats = false;
    host.querySelector('[data-insights]').setAttribute('aria-expanded','false');
    const categories = host.querySelector('.rv-categories');
    if (categories) categories.open = false;
    rememberFilters();
    showResults();
    const results = host.querySelector('[data-results]');
    results?.focus({preventScroll:true});
    host.querySelector('.rv-filter-bar')?.scrollIntoView({block:'start'});
  }

  async function click(event) {
    const button = event.target.closest('button');
    if (!button || !host.contains(button)) return;
    const data = button.dataset;
    if ('moreResults' in data) return showMore(true);
    if (data.choice) {
      const picker = button.closest('[data-picker]');
      if (picker.dataset.picker === 'dimension') {
        dimension = data.choice;
        moreRanks.delete('usual');
      } else {
        order = data.choice;
      }
      rememberFilters();
      const trigger = picker.querySelector('summary');
      picker.open = false;
      trigger.focus({preventScroll:true});
      render(host);
      return;
    }
    if ('askNew' in data) return askNew();
    if ('insights' in data) {
      insightsOpen = !insightsOpen;
      fullStats = false;
      rememberFilters();
      button.setAttribute('aria-expanded', String(insightsOpen));
      showResults();
      return;
    }
    if ('fullStats' in data) {
      fullStats = !fullStats;
      showResults();
      return;
    }
    if (data.outcome && Object.hasOwn(outcomeLabels,data.outcome)) {
      outcome = outcome === data.outcome ? null : data.outcome;
      filter = 'all';
      return showMatches();
    }
    if ('seeResults' in data) return showMatches();
    if (data.period) {
      period = data.period; rememberFilters(); showResults();
      return;
    }
    if (data.moreRanks) {
      if (moreRanks.has(data.moreRanks)) moreRanks.delete(data.moreRanks);
      else moreRanks.add(data.moreRanks);
      showResults();
      return;
    }
    if (data.rank || data.weak) {
      const key = data.weak ? 'topics' : dimension, value = data.weak || data.rank;
      selectedTags.set(key,value);
      if (data.weak) filter = 'learning';
      return showMatches();
    }
    if (data.open) {
      if (button.closest('[data-recap-item]')) {
        resumeId = data.open;
        rememberFilters();
      }
      return openRecord(data.open);
    }
    if ('clearTags' in data) {
      selectedTags.clear(); rememberFilters(); render(host);
      host.querySelector('.rv-categories summary')?.focus({preventScroll:true});
      return;
    }
    if ('backToBook' in data) {
      closeRecap();
      (host.querySelector('[data-next-review]') || host.querySelector('[data-filter="all"]'))?.focus({preventScroll:true});
      return;
    }
    if ('nextReview' in data) return openRecap();
    if (data.resume) return goToQuestion(data.resume);
    if ('hideNotes' in data) {
      const anchor = host.querySelector('[data-recap-jump]').value;
      const current = host.querySelector(`[data-recap-item="${CSS.escape(anchor)}"]`);
      const top = current?.getBoundingClientRect().top;
      hideNotes = !hideNotes;
      button.setAttribute('aria-pressed',String(hideNotes));
      button.textContent = hideNotes ? '展开要点' : '先自己想';
      for (const notes of host.querySelectorAll('.rv-recap-notes')) notes.open = !hideNotes;
      if (hideNotes) {
        for (const fold of host.querySelectorAll('[data-recap-solution], .rv-recap-history')) fold.open = false;
      }
      if (current) window.scrollBy(0,current.getBoundingClientRect().top - top);
      return;
    }
    if (data.mastery) {
      const item = getRecords().find(item => item.id === data.mastery);
      if (item) {
        const card = button.closest('[data-recap-item]');
        const top = card?.getBoundingClientRect().top;
        if (button.disabled) return;
        button.disabled = true;
        try { await setKnown(item.id, !item.known); }
        finally { button.disabled = false; }
        const focus = host.querySelector(`[data-mastery="${CSS.escape(item.id)}"]`)
          || host.querySelector('[data-back-to-book]')
          || host.querySelector('[data-filter][aria-pressed="true"]');
        focus?.focus({preventScroll:true});
        const updated = focus?.closest('[data-recap-item]');
        if (card && updated) window.scrollBy(0,updated.getBoundingClientRect().top - top);
      }
      return;
    }
    if (data.filter || data.chartFilter || 'resetReview' in data) {
      if ('resetReview' in data) {
        query = ''; outcome = null; period = 'all'; selectedTags.clear();
        host.querySelector('[data-review-search]').value = '';
      }
      filter = data.filter || data.chartFilter || 'all';
      if (data.chartFilter) return showMatches();
      rememberFilters(); showResults();
      if ('resetReview' in data) host.querySelector('[data-filter="all"]')?.focus({preventScroll:true});
    }
  }

  return {render, group, renderTrash: (panel, entries, error) => renderTrashPage(panel, entries, error, reloadTrash, restoreRecord)};
}
