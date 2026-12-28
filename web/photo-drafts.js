// Only the order and an idempotency key fit reliably in tab storage. File bodies
// stay in IndexedDB under the confirmed account and login cycle.
const databaseName = 'huihui-photo-drafts';
const storeName = 'pictures';
const lifetime = 7 * 86400000; // The server expires a login after seven days.
const marker = 'huihui.photo-drafts.created';
const retiredPrefix = 'huihui.photo-drafts.retired.';
const manifestKey = owner => 'shiti.photo-draft.' + owner;
let connection;

function database() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(storeName, {keyPath:['owner', 'cycle', 'id']});
        store.createIndex('updated', 'updated');
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = null; };
        try { localStorage.setItem(marker, '1'); } catch {}
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => { connection = null; throw error; });
  }
  return connection;
}

async function transaction(mode, work) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = work(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error || new Error('草稿存储已中断。'));
    tx.onerror = () => reject(tx.error || new Error('草稿存储暂时不可用。'));
  });
}

function hasDatabase() {
  if (connection) return true;
  try { return Boolean(localStorage.getItem(marker)); } catch { return false; }
}

function readManifest(owner, key = manifestKey(owner)) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}

function eraseLogin(owner, cycle) {
  const key = retiredPrefix + cycle;
  const prefix = [owner, cycle];
  return transaction('readwrite', store => store.delete(IDBKeyRange.bound(prefix, [...prefix, []]))).then(() => {
    try { if (localStorage.getItem(key) === owner) localStorage.removeItem(key); } catch {}
  }).catch(() => {});
}

export function retirePhotoDraft(owner, cycle) {
  const previous = readManifest(owner);
  if (!cycle || previous?.cycle === cycle) {
    try { sessionStorage.removeItem(manifestKey(owner)); } catch {}
  }
  if (!previous && !hasDatabase()) return;
  const login = cycle || previous?.cycle;
  if (!login) return;
  // Navigation may tear down the last page during its delete transaction.
  try { localStorage.setItem(retiredPrefix + login, owner); } catch {}
  return eraseLogin(owner, login);
}

// Reclaim a closed tab's inaccessible draft after the login's maximum life.
// A slow tab verifying an old session must not sweep a different live login.
export function collectPhotoDrafts() {
  if (!hasDatabase()) return;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(retiredPrefix)) void eraseLogin(localStorage.getItem(key), key.slice(retiredPrefix.length));
    }
  } catch {}
  void transaction('readwrite', store => {
    const scan = store.index('updated').openKeyCursor(IDBKeyRange.upperBound(Date.now() - lifetime));
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
  }).catch(() => {});
}

export function openPhotoDraft(owner, cycle, isCurrent, {key = manifestKey(owner), limit = 8} = {}) {
  const previous = readManifest(owner, key);
  const sameLogin = previous?.cycle === cycle;
  const initial = sameLogin && Array.isArray(previous.images)
    ? previous.images.filter(image => typeof image?.id === 'string').slice(0, limit) : [];
  let images = initial;
  let attempt = sameLogin ? previous.attempt : null;
  const pendingWrites = new Map();
  let writing = Promise.resolve();

  function remember() {
    if (!isCurrent()) return false;
    try {
      if (images.length || attempt) sessionStorage.setItem(key, JSON.stringify({cycle, images, attempt}));
      else sessionStorage.removeItem(key);
      return true;
    } catch { return false; }
  }

  return {
    initial,
    order(attachments) {
      images = attachments.map(({id, staged}) => ({id, staged:Boolean(staged)}));
      return remember();
    },
    submission(text, attachments) {
      const signature = JSON.stringify([text, attachments.map(photo => photo.id)]);
      if (attempt?.signature !== signature) attempt = {signature, id:crypto.randomUUID()};
      remember();
      return attempt.id;
    },
    accepted() {
      attempt = null;
      remember();
    },
    read(id) {
      return transaction('readonly', store => store.get([owner, cycle, id]));
    },
    write(id, file, prepared, original) {
      const ticket = {};
      pendingWrites.set(id, ticket);
      const wanted = () => isCurrent() && pendingWrites.get(id) === ticket && images.some(image => image.id === id);
      // Private WebKit stores may reject a Blob. Queue the portable byte copies
      // so a batch of camera originals is never converted to buffers at once.
      const saved = writing.then(async () => {
        if (!wanted()) return false;
        const bytes = await file.arrayBuffer();
        if (!wanted()) return false;
        const originalFields = original && original !== file
          ? {originalBytes:await original.arrayBuffer(), originalType:original.type} : {};
        if (!wanted()) return false;
        const key = await transaction('readwrite', store => wanted() &&
          store.put({owner, cycle, id, updated:Date.now(), bytes, type:file.type, prepared, ...originalFields}));
        return Boolean(key);
      }).finally(() => { if (pendingWrites.get(id) === ticket) pendingWrites.delete(id); });
      writing = saved.catch(() => {});
      return saved;
    },
    remove(ids) {
      if (!ids.length || !hasDatabase()) return;
      return transaction('readwrite', store => {
        for (const id of ids) store.delete([owner, cycle, id]);
      }).catch(() => {});
    }
  };
}
