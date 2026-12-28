import { collectPhotoDrafts, retirePhotoDraft } from './photo-drafts.js';

// sessionStorage is private to each tab. Keep the last confirmed owner across
// reloads so an expired or switched session also retires that tab's drafts.
const ownerKey = 'shiti.tab.owner';
const cycleKey = userId => 'shiti.tab.cycle.' + userId;
const boundaryKey = userId => 'shiti.legacy-ended.' + userId;
let activeOwner = null;
let activeCycle = null;

export const newQuestionKey = userId => 'shiti.question.draft.' + userId;
export const replyDraftPrefix = userId => 'shiti.draft.' + userId + '.';
export const studyViewKey = userId => 'shiti.view.' + userId;
export const tabHasUser = userId => Boolean(userId) && activeOwner === userId;

export const tabUserCycle = userId => tabHasUser(userId) ? activeCycle : null;

export const recordSaveKey = userId => replyDraftPrefix(userId) + "pending-record-edits";

export function hasPendingRecordEdits() {
  try {
    const owner = sessionStorage.getItem(ownerKey);
    return Boolean(owner && sessionStorage.getItem(recordSaveKey(owner)));
  } catch { return false; }
}

export function markLoginBoundary(userId) {
  // Only older tabs lack a cycle label. Once a login or logout has been
  // observed here, those unlabelled drafts can no longer be safely adopted.
  try { localStorage.setItem(boundaryKey(userId), '1'); } catch {}
}

export function clearTabUser(userId, expectedCycle) {
  if (typeof userId !== 'string' || !userId) return;
  let prior = activeOwner === userId ? activeCycle : null;
  try { prior ??= sessionStorage.getItem(cycleKey(userId)); } catch {}
  if (expectedCycle && prior && prior !== expectedCycle) return;
  if (activeOwner === userId) {
    activeOwner = null;
    activeCycle = null;
  }
  try {
    sessionStorage.removeItem(newQuestionKey(userId));
    sessionStorage.removeItem(studyViewKey(userId));
    sessionStorage.removeItem(cycleKey(userId));
    const prefix = replyDraftPrefix(userId);
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
    }
    if (sessionStorage.getItem(ownerKey) === userId) sessionStorage.removeItem(ownerKey);
  } catch { /* Some private browsing modes disable web storage. */ }
  return retirePhotoDraft(userId, expectedCycle || prior);
}

export function confirmTabUser(userId, cycle) {
  let previous = activeOwner;
  try { previous ??= sessionStorage.getItem(ownerKey); } catch {}
  if (previous && previous !== userId) {
    markLoginBoundary(previous);
    clearTabUser(previous);
  }
  if (userId) {
    let prior = activeOwner === userId ? activeCycle : null;
    try { prior ??= sessionStorage.getItem(cycleKey(userId)); } catch {}
    let legacyEnded = true;
    try { legacyEnded = localStorage.getItem(boundaryKey(userId)) !== null; } catch {}
    if (prior ? prior !== cycle : legacyEnded) clearTabUser(userId);
  }
  activeOwner = userId;
  activeCycle = cycle ?? null;
  collectPhotoDrafts();
  if (userId) {
    try {
      sessionStorage.setItem(ownerKey, userId);
      sessionStorage.setItem(cycleKey(userId), cycle);
    } catch {}
  }
}

export async function fetchPrivate(url, options) {
  const response = await fetch(url, options);
  if (response.status === 401 || response.status === 403) {
    // A 403 may also mean the proxy rejected the request. Confirm the actual
    // account with /api/session before discarding any unsent work.
    window.dispatchEvent(new Event('shiti-check-session'));
  }
  return response;
}

export async function logoutConfirmed(response) {
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (!response.ok || type !== 'application/json') return false;
  try { return (await response.json())?.ok === true; } catch { return false; }
}
