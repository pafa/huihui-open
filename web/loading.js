const pending = new WeakMap();
const stylesheets = new Map();
const modules = new Map();

// Some browsers retain a rejected module graph. All callers share the working
// instance and use a fresh module URL only after an actual load failure.
export function loadModule(url) {
  const key = url.href;
  const state = modules.get(key) || {attempt:0};
  modules.set(key,state);
  if (!state.ready) {
    const target = new URL(key);
    if (state.attempt) target.searchParams.set('retry',String(state.attempt));
    state.ready = import(target.href).catch(error => {
      state.attempt++;
      state.ready = null;
      throw error;
    });
  }
  return state.ready;
}

export function loadStylesheet(url) {
  const href = String(url);
  if (!stylesheets.has(href)) {
    const ready = new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = () => resolve();
      link.onerror = () => {
        link.remove();
        stylesheets.delete(href);
        reject(new Error('暂时无法读取页面样式。'));
      };
      document.head.append(link);
    });
    stylesheets.set(href, ready);
  }
  return stylesheets.get(href);
}

// A newer read owns the region. A late completion from an older read cannot
// clear the current status or animate the wrong page.
export function beginLoading(region, {placeholder, status, message} = {}) {
  pending.get(region)?.();
  let shown = false;
  region.setAttribute('aria-busy', 'true');
  const placeholderTimer = placeholder && setTimeout(() => {
    shown = true;
    placeholder();
  }, 150);
  const messageTimer = status && message && setTimeout(() => {
    shown = true;
    status.textContent = message;
  }, 1000);
  function finish({reveal = false} = {}) {
    if (pending.get(region) !== finish) return;
    pending.delete(region);
    clearTimeout(placeholderTimer);
    clearTimeout(messageTimer);
    region.removeAttribute('aria-busy');
    if (status && status.textContent === message) status.textContent = '';
    if (reveal && shown && region.ownerDocument?.defaultView?.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
      // A one-shot reveal cannot restart when a cached panel becomes visible again.
      region.animate?.([{opacity:0}, {opacity:1}], {duration:100, easing:'ease-out'});
    }
  }
  pending.set(region, finish);
  return finish;
}
