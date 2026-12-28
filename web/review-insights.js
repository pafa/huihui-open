export const periods = {all:'全部时间', month:'近一个月', half:'近半年', year:'近一年'};
export const missingTag = '未标注';
const compareLabel = new Intl.Collator('zh-CN', {numeric:true}).compare;

export function collectionDay(created) {
  if (!Number.isFinite(created) || created <= 0) return null;
  const day = new Date(created);
  if (!Number.isFinite(day.getTime())) return null;
  const year = day.getFullYear(), month = day.getMonth() + 1, date = day.getDate();
  const iso = [year, String(month).padStart(2, '0'), String(date).padStart(2, '0')].join('-');
  return {iso, label:`${month}月${date}日`};
}

export function periodStart(period, now) {
  const months = {month:1, half:6, year:12}[period];
  if (!months) return null;
  const first = new Date(now.getFullYear(), now.getMonth() - months, 1);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  first.setDate(Math.min(now.getDate(), lastDay));
  return first;
}

export function inPeriod(items, period, now) {
  const start = periodStart(period, now);
  if (!start) return items;
  return items.filter(item => item.created >= +start && item.created <= +now);
}

export function tagValues(classification, field) {
  const value = classification?.[field];
  if (field === 'stage' && value === '不确定') return ['学段待定'];
  const clean = (Array.isArray(value) ? value : [value])
    .filter(text => typeof text === 'string').map(text => text.trim())
    .filter(text => text && text !== '不确定' && text !== missingTag);
  return [...new Set(clean)];
}

export function matchesTags(item, selected, except) {
  for (const [field, value] of selected) {
    if (field === except) continue;
    const tags = tagValues(item.classification, field);
    if (value === missingTag ? tags.length > 0 : !tags.includes(value)) return false;
  }
  return true;
}

export function matchesMastery(item, mastery) {
  return mastery === 'all' || Boolean(item.known) === (mastery === 'familiar');
}

export function masteryCounts(items) {
  const familiar = items.filter(item => item.known).length;
  return {all:items.length, familiar, learning:items.length - familiar};
}

export function tagRanking(items, field) {
  const counts = new Map();
  let missing = 0;
  for (const item of items) {
    const tags = tagValues(item.classification, field);
    if (!tags.length) missing++;
    for (const tag of tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  const rows = [...counts].sort(([a, n], [b, m]) => m - n || compareLabel(a,b));
  return {rows, missing};
}

const submitted = event => event.mode === 'grade' && !event.reveal && (event.hasMessage || event.message?.trim() || event.imageIds?.length);
export const attempts = item => item.events.filter(submitted);
export const outcomeLabels = {
  added:'新增收录', corrected:'已订正', independent:'独立答对', repeated:'重复出错', due:'值得再试'
};

// Count a practice once, in event order. A later retry cannot turn a hint,
// an ungraded submission or an answer viewed earlier into an independent win.
export function learningOutcome(item, now) {
  const seen = new Set(), revealed = new Set(), helped = new Set();
  let right = 0, graded = 0, unknown = 0, hinted = 0, read = 0, misses = 0, last = 0, latest;
  for (const event of item.events) {
    const id = event.practiceId || event.relatedPractice;
    if (!id) continue;
    if (event.reveal && event.reply) revealed.add(id);
    if (event.mode === 'followup' && event.reply) helped.add(id);
    if (!submitted(event)) continue;
    const verdict = event.reply?.verdict;
    if (['partial','wrong'].includes(verdict)) misses++;
    latest = verdict;
    last = event.created || item.created;
    if (seen.has(id)) continue;
    seen.add(id);
    if (revealed.has(id)) read++;
    else if (event.assisted || helped.has(id)) hinted++;
    else if (!['correct','partial','wrong'].includes(verdict)) unknown++;
    else {
      graded++;
      if (verdict === 'correct') right++;
    }
  }
  const due = !item.known && (['partial','wrong'].includes(latest) ||
    +now - (last || item.created) >= (latest === 'correct' ? 7 : 1) * 86400000);
  return {added:true, corrected:Boolean(item.batchSource?.corrected), repeated:misses >= 2,
    independent:right > 0, due, right, graded, unknown, hinted, read};
}

export function learningSummary(items, now) {
  const totals = {graded:0, right:0, unknown:0, hinted:0, read:0};
  const groups = Object.fromEntries(Object.keys(outcomeLabels).map(key => [key, new Set()]));
  for (const item of items) {
    const outcome = learningOutcome(item, now);
    for (const key of Object.keys(totals)) totals[key] += outcome[key];
    for (const [key, ids] of Object.entries(groups)) if (outcome[key]) ids.add(item.id);
  }
  return {groups, ...totals};
}
export const canPractice = item => item.events.some(event => event.mode === 'solve' && event.reply);

export function reviewQueue(items) {
  return items.filter(item => !item.known).map(item => {
    // An attempt saved before timestamps were introduced still counts as tried.
    const last = attempts(item).reduce((time, event) => Math.max(time, Number(event.created) || item.created), 0);
    return {item, last, solved:canPractice(item)};
  }).sort((a,b) => Number(b.solved) - Number(a.solved) ||
    a.last - b.last || a.item.created - b.item.created).map(entry => entry.item);
}

// Keep this round's positions through re-renders and mastery changes. Only keep
// ids between renders: a removed question must disappear, including its photos.
export function reviewRound(items, order) {
  if (!order) return reviewQueue(items);
  const records = new Map(items.map(item => [item.id, item]));
  return order.map(id => records.get(id)).filter(Boolean);
}

// The mastery tabs share one denominator. Review always uses the whole book,
// even when a query, date, category or mastery tab narrows the visible list.
export function reviewScope(searched, selectedTags, filter, order) {
  const tagged = searched.filter(item => matchesTags(item, selectedTags));
  const visible = tagged.filter(item => matchesMastery(item, filter))
    .sort((a,b) => order === 'recent' ? b.created - a.created : a.created - b.created);
  return {tagged, counts:masteryCounts(tagged), visible};
}

function weekStart(now) {
  return +new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getDay() + 6) % 7);
}

export function weeklyActivity(items, now) {
  const relativeDay = offset => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const monday = weekStart(now);
  const counts = {questions:0, practice:0, homework:0, exam:0, views:0};
  const days = Array.from({length:7}, (_,i) => ({date:relativeDay(i - 6), ...counts}));
  const byDay = new Map(days.map(day => [+day.date, day]));
  const weekly = {...counts, days};
  function count(value, kind) {
    if (!Number.isFinite(value) || value > +now) return;
    const date = new Date(value);
    date.setHours(0,0,0,0);
    if (+date >= monday) weekly[kind]++;
    const day = byDay.get(+date);
    if (day) day[kind]++;
  }
  for (const item of items) {
    if (item.batchSource?.excluded) continue;
    const kind = item.batchSource?.kind;
    count(item.created, ['homework','exam'].includes(kind) ? kind : 'questions');
    for (const event of item.events) {
      if (event.mode === 'grade' && event.reveal && event.reply) count(event.created, 'views');
    }
    for (const event of attempts(item)) count(event.created,'practice');
  }
  return weekly;
}
