// Delivery is observed when the answer or retry control enters the foreground
// viewport. Completing a job while its tab is hidden is a separate event.
export function operationFeedback(userId, active, storageKey) {
  const pending = new Map();
  const acknowledged = new Set();
  let observer;
  let sending = false;
  let retryTimer, failures = 0;
  const maxAge=7*86400000;
  // Only batch timing receipts contain no student content and opt into reload recovery.
  if (storageKey && active()) {
    try {
      for (const key of JSON.parse(sessionStorage.getItem(storageKey+'.acked') || '[]').slice(-128)) acknowledged.add(key);
      for (const [key,entry] of JSON.parse(sessionStorage.getItem(storageKey) || '[]').slice(-64)) {
        if (['batch_uploaded','batch_result_visible'].includes(entry.body.signal) &&
            entry.queued<=Date.now() && Date.now()-entry.queued<maxAge) pending.set(key,entry);
      }
    } catch {}
  }
  function persist() {
    if (!storageKey || !active()) return;
    try {
      if (acknowledged.size) sessionStorage.setItem(storageKey+'.acked',JSON.stringify([...acknowledged].slice(-128)));
      if (pending.size) sessionStorage.setItem(storageKey,JSON.stringify([...pending]));
      else sessionStorage.removeItem(storageKey);
    } catch {}
  }

  function enqueue(recordId, eventId, signal) {
    if (!active() || !recordId || !eventId) return;
    const day = signal === 'review_viewed' ? Math.floor((Date.now()+8*3600000)/86400000) : '';
    const key = [recordId, eventId, signal, day].join('/');
    enqueueBody(key, {recordId, eventId, signal});
  }

  function enqueueBody(key, body) {
    if (!active() || acknowledged.has(key) || pending.has(key)) return;
    // The server deduplicates across tabs and refreshes. Limit this tab's
    // buffer even when the reporting endpoint cannot be reached.
    if (pending.size >= 64) pending.delete(pending.keys().next().value);
    pending.set(key, {body, queued:Date.now()});
    persist();
    void flush();
  }

  async function flush() {
    if (!active() || sending || !pending.size) return;
    clearTimeout(retryTimer);
    sending = true;
    try {
      for (const [key, {body,queued}] of pending) {
        if (!active()) return;
        const response = await fetch('/api/operations/feedback', {
          method:'POST', credentials:'same-origin', cache:'no-store',
          headers:{'Content-Type':'application/json', 'X-Notebook-User':userId},
          body:JSON.stringify(body.signal==="batch_result_visible"?{...body,deliveryLagMs:Math.max(0,Date.now()-queued)}:body), signal:AbortSignal.timeout(5000),
        });
        if (response.status === 401 || response.status === 403) { pending.clear(); return; }
        if (!response.ok && ![400,404,410].includes(response.status)) break;
        pending.delete(key);
        failures = 0;
        acknowledged.add(key);
        if (acknowledged.size > 512) acknowledged.delete(acknowledged.values().next().value);
      }
    } catch {
      // Learning continues offline. Try again on the next foreground/online event.
    } finally {
      persist();
      sending = false;
      if (pending.size && active() && failures < 3) {
        retryTimer = setTimeout(flush, [2000,8000,30000][failures++]);
      }
    }
  }

  function observe(panel, recordId) {
    observer?.disconnect();
    if (!active() || document.hidden || typeof IntersectionObserver !== 'function') return;
    observer = new IntersectionObserver(entries => {
      if (!active() || document.hidden) return;
      for (const entry of entries) {
        const el = entry.target;
        if (!entry.isIntersecting || !entry.intersectionRect.width || !entry.intersectionRect.height ||
            !el.isConnected || !panel.contains(el)) continue;
        const eventId = el.dataset.explanation || el.dataset.retry || el.dataset.practiceResult || el.dataset.practiceError;
        const signal = el.dataset.retry || el.dataset.practiceError ? 'error_visible' : 'answer_visible';
        enqueue(recordId, eventId, signal);
        observer.unobserve(el);
      }
    });
    for (const el of panel.querySelectorAll('[data-explanation],[data-retry],[data-practice-result],[data-practice-error]')) {
      observer.observe(el);
    }
  }

  return {enqueue, enqueueBody, flush, observe};
}
