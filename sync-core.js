/* Habitat/Footprint — cloud upload core. Shared by the page and service worker.
 * Uploads every item of the IndexedDB "outbox" store ({path, blob, updated}) through an adapter:
 *   PUT  /v1/disk/resources?path=<dir>            (create folders, 409 = exists)
 *   GET  /v1/disk/resources/upload?path=<file>&overwrite=true  -> {href, method}
 *   PUT  <href> body=blob
 */
(function (root) {
  'use strict';
  const API = 'https://cloud-api.yandex.net/v1/disk/resources';
  const DB_NAME = 'habitat-footprint';

  function openDb() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME); // current version; the page performs upgrades
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  function req(db, store, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const r = fn(tx.objectStore(store));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  const getAll = (db, store) => req(db, store, 'readonly', (s) => s.getAll());
  const get = (db, store, key) => req(db, store, 'readonly', (s) => s.get(key));
  const put = (db, store, obj) => req(db, store, 'readwrite', (s) => s.put(obj));
  const del = (db, store, key) => req(db, store, 'readwrite', (s) => s.delete(key));
  const count = (db, store) => req(db, store, 'readonly', (s) => s.count());
  async function getMeta(db, key) { const r = await get(db, 'meta', key); return r ? r.value : null; }
  const putMeta = (db, key, value) => put(db, 'meta', { key, value });

  class AuthError extends Error { constructor(m) { super(m); this.name = 'AuthError'; } }

  function hdr(token) { return { Authorization: 'OAuth ' + token }; }
  async function check(r, what) {
    if (r.status === 401 || r.status === 403) throw new AuthError(what + ' ' + r.status);
    return r;
  }
  // fetch with a timeout: a stalled request (weak mobile link, page suspended) must not block the queue forever
  async function fetchT(url, opts, ms) {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), ms) : null;
    try { return await fetch(url, Object.assign({}, opts, ac ? { signal: ac.signal } : {})); }
    catch (e) { if (e && e.name === 'AbortError') throw new Error('timeout'); throw e; }
    finally { if (t) clearTimeout(t); }
  }
  function yandexAdapter(token) {
    const dirCache = new Set();
    async function ensureDir(dir) {
      const parts = dir.split('/').filter(Boolean);
      let cur = '';
      for (const p of parts) {
        cur += '/' + p;
        if (dirCache.has(cur)) continue;
        const r = await check(await fetchT(`${API}?path=${encodeURIComponent(cur)}`, { method: 'PUT', headers: hdr(token) }, 30000), 'mkdir');
        if (!(r.ok || r.status === 409)) throw new Error(`mkdir ${cur}: HTTP ${r.status}`);
        dirCache.add(cur);
      }
    }
    async function uploadOne(path, blob) {
      const full = path.startsWith('/') ? path : '/' + path;
      await ensureDir(full.slice(0, full.lastIndexOf('/')));
      const r = await check(await fetchT(`${API}/upload?path=${encodeURIComponent(full)}&overwrite=true`, { headers: hdr(token) }, 30000), 'upload-url');
      if (!r.ok) throw new Error(`upload-url: HTTP ${r.status}`);
      const { href, method } = await r.json();
      // allow at least 60 s, or ~5 KB/s for big photos on a weak link
      const u = await fetchT(href, { method: method || 'PUT', body: blob }, Math.max(60000, ((blob && blob.size) || 0) / 5));
      if (!(u.ok || u.status === 201 || u.status === 202)) throw new Error(`put: HTTP ${u.status}`);
    }
    async function deleteOne(path) {
      const full = path.startsWith('/') ? path : '/' + path;
      const r = await check(await fetchT(`${API}?path=${encodeURIComponent(full)}&permanently=true`, { method: 'DELETE', headers: hdr(token) }, 30000), 'delete');
      if (!(r.ok || r.status === 202 || r.status === 204 || r.status === 404)) throw new Error(`delete: HTTP ${r.status}`);
    }
    return { id: 'yandex', ensureDir, uploadOne, deleteOne };
  }
  async function uploadRetry(adapter, path, blob, op) {
    let err;
    for (let i = 0; i < 3; i++) {
      try { return op === 'delete' ? await adapter.deleteOne(path) : await adapter.uploadOne(path, blob); }
      catch (e) {
        if (e && e.name === 'AuthError') throw e;
        err = e;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
        await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
      }
    }
    throw err;
  }

  /** Upload the outbox. Small data files (CSV/GPX) go first, then photos, oldest first.
   *  A failed file does not stop the other files. Re-queued newer versions are preserved.
   *  Cloud adapters have stable ids. `targets` and per-cloud `sent` receipts keep a file
   *  queued until every required cloud has received that exact version. */
  async function processOutbox(db, adapter, onProgress) {
    const adapters = (Array.isArray(adapter) ? adapter : [adapter]).filter(Boolean);
    if (!adapters.length) return 0;
    const tracked = adapters.some((a) => a.id);
    const rank = (it) => (it.op === 'delete' ? 1 : /\.jpe?g$/i.test(it.path) ? 2 : 0);
    const items = (await getAll(db, 'outbox')).sort((a, b) =>
      (rank(a) - rank(b)) || ((a.updated || 0) - (b.updated || 0)));
    let done = 0, failed = 0, streak = 0, lastErr = null;
    const completed = new Set(), disabled = new Set(), authClouds = new Set(), cloudStreaks = new Map();
    for (let i = 0; i < items.length; i++) {
      const original = items[i];
      let stop = false;
      if (tracked) {
        const required = original.targets || ['yandex'];
        for (const current of adapters) {
          const cloudId = current.id || 'yandex';
          if (!required.includes(cloudId) || disabled.has(cloudId)
            || (original.sent && original.sent[cloudId] === original.updated)) continue;
          try {
            await uploadRetry(current, original.path, original.blob, original.op);
            cloudStreaks.set(cloudId, 0);
            const latest = await get(db, 'outbox', original.path);
            if (!latest || latest.updated !== original.updated) break; // a newer version is already queued
            const sent = Object.assign({}, latest.sent || {});
            sent[cloudId] = original.updated;
            await put(db, 'outbox', Object.assign({}, latest, { sent }));
          } catch (e) {
            failed++; lastErr = e;
            const n = (cloudStreaks.get(cloudId) || 0) + 1;
            cloudStreaks.set(cloudId, n);
            if (e && e.name === 'AuthError') { authClouds.add(cloudId); disabled.add(cloudId); }
            else if (n >= 4) disabled.add(cloudId);
            if (typeof navigator !== 'undefined' && navigator.onLine === false) { stop = true; break; }
          }
        }
        const latest = await get(db, 'outbox', original.path);
        if (latest && latest.updated === original.updated) {
          const sent = latest.sent || {};
          if (required.every((cloudId) => sent[cloudId] === original.updated)) {
            await del(db, 'outbox', original.path);
            completed.add(original.path); done++;
          }
        }
      } else {
        // Backward-compatible single adapter, also used by the isolated test build.
        try {
          await uploadRetry(adapters[0], original.path, original.blob, original.op);
          const cur = await get(db, 'outbox', original.path);
          if (cur && cur.updated === original.updated) await del(db, 'outbox', original.path);
          completed.add(original.path); done++; streak = 0;
        } catch (e) {
          if (e && e.name === 'AuthError') throw e;
          failed++; streak++; lastErr = e;
          if (streak >= 4 || (typeof navigator !== 'undefined' && navigator.onLine === false)) stop = true;
        }
      }
      if (onProgress) onProgress(i + 1, items.length, done);
      if (stop) break;
    }
    if (done) await putMeta(db, 'lastSync', Date.now());
    if (failed || streak) {
      const left = items.filter((it) => !completed.has(it.path)).length;
      const err = new Error(`${(lastErr && lastErr.message) || lastErr} (${left})`);
      err.uploaded = done;
      err.authClouds = Array.from(authClouds);
      throw err;
    }
    await putMeta(db, 'lastError', null);
    return done;
  }

  root.H32Sync = { openDb, getAll, get, put, del, count, getMeta, putMeta, processOutbox, yandexAdapter, AuthError };
})(typeof self !== 'undefined' ? self : window);
