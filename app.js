/* Habitat/Footprint — field points, animal signs, track and photos (fork of Habitat 32).
 * OpenLayers map with offline tiles, geolocation, IndexedDB + OPFS storage, CSV/GPX/ZIP export,
 * Web Share, in-app camera with compass, level, contrast and track measurement (5 cm reference card),
 * automatic upload to Yandex Disk with optional Baidu Netdisk mirroring. UI languages: Russian / Chinese (i18n.js). Static, no build step. Requires HTTPS.
 */
(function () {
  'use strict';

  // ---------- constants ----------
  const APP_VERSION = '47';
  const APP_NAME = 'Habitat/Footprint';
  const LS = 'hf_';                                 // localStorage prefix (old app used fp_)
  const TRACK_MIN_SECONDS = 5;
  const TRACK_MIN_METERS = 5;
  const DB_NAME = 'habitat-footprint';
  const DB_VERSION = 1;
  const SNOW_AREA_CM2 = 50;
  const SNOW_HEIGHT_COUNT = 10;
  const SNOW_MASS_COUNT = 3;
  const SNOW_PLANS = [{ id: '4-1', heights: 4, masses: 1 }, { id: '8-2', heights: 8, masses: 2 }, { id: '10-3', heights: 10, masses: 3 }];
  const OLD_DB_NAME = 'field-points';               // Habitat 32 (read-only import)
  const YD_ROOT = 'IPEE/Habitat32';         // Yandex Disk folder
  const YD_CLIENT_ID = '1a41c4a990134194996b23e022088a33'; // Yandex OAuth app "Habitat 32"
  const SYNC_DEBOUNCE_MS = 15 * 1000;
  const SYNC_MAX_WAIT_MS = 120 * 1000;
  const SYNC_TRACK_MS = 15 * 60 * 1000;
  const SYNC_BACKOFF_MIN = [1, 2, 5, 10];
  const PREFETCH_ZOOMS = [15, 14, 13, 12, 11, 10];
  const PREFETCH_RADIUS_M = 2500;
  const PREFETCH_MAX = 600;
  const PREFETCH_MIN_INTERVAL = 30000;
  const CAM_FOV_H = 50;
  const MAX_SIDE = 4000;                            // longest side of a saved photo, px
  const JPEG_Q = 0.92;
  const VIEW_H_MAX = 20;                            // |pitch| <= 20° -> horizontal (habitat)
  const VIEW_DOWN_MAX = -45;                        // pitch <= -45° -> from above (track or a chain of tracks)
  const VIEW_UP_MIN = 45;                           // pitch >= 45° -> upwards (canopy)
  const LVL_ROLL_OK = 2, LVL_NADIR_OK = 10;         // level turns green: horizon roll <= 2°, from above <= 10° from plumb
  const FAV_HALF_LIFE_D = 3;
  const CARD_CM = 5;

  // ---------- localStorage (migrates fp_* values of Habitat 32 on first start) ----------
  const lsGet = (k) => localStorage.getItem(LS + k);
  const lsSet = (k, v) => localStorage.setItem(LS + k, v);
  const lsDel = (k) => localStorage.removeItem(LS + k);
  if (!lsGet('init')) {
    for (const k of ['observer', 'lang', 'ytoken', 'tdtkey', 'region', 'basemap', 'lc', 'lc_op']) {
      const v = localStorage.getItem('fp_' + k); if (v != null && lsGet(k) == null) lsSet(k, v);
    }
    lsSet('init', '1');
  }

  // ---------- i18n ----------
  const I18N = window.H32_I18N || { ru: {}, zh: {} };
  let lang = lsGet('lang') || 'ru';
  if (!I18N[lang]) lang = 'ru';
  function t(key, params) {
    let s = (I18N[lang] && I18N[lang][key]) || (I18N.ru && I18N.ru[key]) || key;
    if (params) for (const k of Object.keys(params)) s = s.split('{' + k + '}').join(String(params[k]));
    return s;
  }
  const tr = (key, params) => { const l = lang; lang = 'ru'; const s = t(key, params); lang = l; return s; }; // Russian (data files)
  function applyLang() {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'ru';
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.getAttribute('data-i18n')); });
    document.querySelectorAll('[data-i18n-html]').forEach((el) => { el.innerHTML = t(el.getAttribute('data-i18n-html')); });
    document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.placeholder = t(el.getAttribute('data-i18n-ph')); });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.getAttribute('data-i18n-title')); });
  }

  // ---------- helpers ----------
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, '0');
  function todayKey(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function fileDate(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  const dayDate = (dk) => new Date(dk + 'T12:00:00');
  function localDateTime(d) { return `${todayKey(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
  function hm(ts) { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  function safeName(s) { return String(s || 'Observer').trim().replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 40) || 'Observer'; }
  function csvCell(v) {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n\r;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const num = (v, d) => (v == null || isNaN(v) ? '' : Number(v).toFixed(d));
  const snowExternalId = (snow) => snow && snow.external_id != null ? String(snow.external_id) : '';
  function snowRecord(metrics, externalId) {
    const id = String(externalId == null ? '' : externalId).trim();
    return Object.assign({ plan: metrics.plan.id, heights_cm: metrics.heights, masses_g: metrics.masses }, id ? { external_id: id } : {});
  }
  function xmlEsc(s) { return String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c])); }
  const esc = xmlEsc;
  function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371000, toRad = (x) => (x * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function bearing(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180, y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
    const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
    return ((Math.atan2(y, x) / r) + 360) % 360;
  }
  function setStatus(msg, isError) { const el = $('status'); el.textContent = msg; el.style.color = isError ? '#ff8a80' : ''; }
  function toast(msg, isError) {
    const el = $('toast'); el.textContent = msg; el.classList.toggle('err', !!isError); el.classList.remove('hidden');
    clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.add('hidden'), 3200);
  }
  function vibrate(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch (_) {} }
  const fmt1 = (v) => (Math.round(v * 10) / 10).toLocaleString(lang === 'zh' ? 'zh-CN' : 'ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const fmt1ru = (v) => (Math.round(v * 10) / 10).toFixed(1).replace('.', ',');
  const fmtSnow = (v, d) => Number(v).toLocaleString(lang === 'zh' ? 'zh-CN' : 'ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d });
  function parseSnowValue(raw) {
    const s = String(raw == null ? '' : raw).trim().replace(',', '.');
    if (!s) return null;
    if (!/^\d+(?:\.\d)?$/.test(s)) return NaN;
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  }
  function sampleStats(values) {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    return { mean, sd: Math.sqrt(variance) };
  }
  function snowMetrics(snow) {
    if (!snow || !Array.isArray(snow.heights_cm) || !Array.isArray(snow.masses_g)) return null;
    const plan = SNOW_PLANS.find((p) => p.id === snow.plan)
      || SNOW_PLANS.find((p) => p.heights === snow.heights_cm.length && p.masses === snow.masses_g.length);
    if (!plan || snow.heights_cm.length !== plan.heights || snow.masses_g.length !== plan.masses) return null;
    const heights = snow.heights_cm.map(parseSnowValue), masses = snow.masses_g.map(parseSnowValue);
    if (heights.some((v) => v == null || !Number.isFinite(v) || v <= 0)
      || masses.some((v) => v == null || !Number.isFinite(v) || v < 0)) return null;
    const h = sampleStats(heights), m = sampleStats(masses);
    const density = m.mean / (SNOW_AREA_CM2 * h.mean);
    const densitySd = Math.hypot(m.sd / (SNOW_AREA_CM2 * h.mean), m.mean * h.sd / (SNOW_AREA_CM2 * h.mean ** 2));
    return {
      plan, heights, masses, heightMean: h.mean, heightSd: h.sd, massMean: m.mean, massSd: m.sd,
      densityMean: density, densitySd,
      sweMean: m.mean * 10 / SNOW_AREA_CM2, sweSd: m.sd * 10 / SNOW_AREA_CM2
    };
  }
  function snowInputResult(heights, masses, planId) {
    const plan = SNOW_PLANS.find((p) => p.id === planId) || SNOW_PLANS[0];
    const rawHeights = Array.from({ length: plan.heights }, (_, i) => String(heights[i] == null ? '' : heights[i]));
    const rawMasses = Array.from({ length: plan.masses }, (_, i) => String(masses[i] == null ? '' : masses[i]));
    const hasInput = rawHeights.concat(rawMasses).some((v) => v.trim() !== '');
    if (!hasInput) return { hasInput: false, metrics: null };
    if (rawHeights.some((v) => !v.trim()) || rawMasses.some((v) => !v.trim())) return { hasInput: true, error: 'incomplete', plan };
    const metrics = snowMetrics({ plan: plan.id, heights_cm: rawHeights, masses_g: rawMasses });
    return metrics ? { hasInput: true, metrics } : { hasInput: true, error: 'invalid' };
  }
  const S = window.H32Sync;
  const scripts = {};
  function loadScript(src) {
    if (!scripts[src]) scripts[src] = new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => { delete scripts[src]; rej(new Error('load ' + src)); }; document.head.appendChild(s); });
    return scripts[src];
  }
  const idle = (fn, ms) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: ms || 3000 }) : setTimeout(fn, 200));

  // ---------- IndexedDB ----------
  let db;
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('points')) d.createObjectStore('points', { keyPath: 'id', autoIncrement: true }).createIndex('byDay', ['observer', 'date_local'], { unique: false });
        if (!d.objectStoreNames.contains('track')) d.createObjectStore('track', { keyPath: 'id', autoIncrement: true }).createIndex('byDay', ['observer', 'date_local'], { unique: false });
        if (!d.objectStoreNames.contains('photos')) {
          const p = d.createObjectStore('photos', { keyPath: 'id', autoIncrement: true });
          p.createIndex('byDay', ['observer', 'date_local'], { unique: false });
          p.createIndex('byPoint', 'point_id', { unique: false });
        }
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'path' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function dbReq(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const r = fn(db.transaction(store, mode).objectStore(store));
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
    });
  }
  const dbAdd = (store, obj) => dbReq(store, 'readwrite', (s) => s.add(obj));
  const dbPut = (store, obj) => dbReq(store, 'readwrite', (s) => s.put(obj));
  const dbDel = (store, key) => dbReq(store, 'readwrite', (s) => s.delete(key));
  const dbGetDay = (store, obs, dk) => dbReq(store, 'readonly', (s) => s.index('byDay').getAll(IDBKeyRange.only([obs, dk]))).then((a) => a.sort((x, y) => x.id - y.id));
  function dbDeleteDay(store, obs, dk) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      const r = tx.objectStore(store).index('byDay').openCursor(IDBKeyRange.only([obs, dk]));
      r.onsuccess = () => { const c = r.result; if (c) { c.delete(); c.continue(); } };
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    });
  }
  // distinct days with data for an observer (keys only, no blobs read)
  async function listDays(obs) {
    const set = new Set();
    for (const store of ['points', 'track', 'photos']) {
      await new Promise((resolve) => {
        const r = db.transaction(store, 'readonly').objectStore(store).index('byDay').openKeyCursor(IDBKeyRange.bound([obs, ''], [obs, '\uffff']));
        r.onsuccess = () => {
          const c = r.result; if (!c) { resolve(); return; }
          set.add(c.key[1]); c.continue([obs, c.key[1] + '\u0000']);
        };
        r.onerror = () => resolve();
      });
    }
    return Array.from(set).sort().reverse();
  }
  const getMeta = (k) => S.getMeta(db, k).catch(() => null);
  const putMeta = (k, v) => S.putMeta(db, k, v).catch(() => {});

  // ---------- OPFS mirror (best effort, debounced) ----------
  let opfsRoot = null;
  async function initOpfs() {
    try {
      if (navigator.storage && navigator.storage.getDirectory) {
        opfsRoot = await navigator.storage.getDirectory();
        if (navigator.storage.persist) navigator.storage.persist().catch(() => {});
      }
    } catch (_) { opfsRoot = null; }
  }
  async function opfsWrite(name, text) {
    if (!opfsRoot) return;
    try { const fh = await opfsRoot.getFileHandle(name, { create: true }); const w = await fh.createWritable(); await w.write(text); await w.close(); } catch (_) {}
  }
  async function opfsRemove(name) { if (!opfsRoot) return; try { await opfsRoot.removeEntry(name); } catch (_) {} }

  // ---------- state ----------
  let observer = null;
  const emptyDay = (dk) => ({ day: dk, points: [], track: [], photos: [] });
  let T = emptyDay(todayKey());   // today (recording)
  let V = T;                      // day shown on the map / in the list
  let curSeg = 1;                 // current track segment of today
  let tracking = false;
  let watchId = null;
  let lastFix = null;
  let wakeLock = null;
  let firstFixCentered = false;
  let draftSigns = [];            // signs of the point being recorded
  let draftSnowHeights = Array(SNOW_HEIGHT_COUNT).fill('');
  let draftSnowMasses = Array(SNOW_MASS_COUNT).fill('');
  let draftSnowPlan = '4-1';

  // ---------- habitat + animal reference database (generated habitats.js) ----------
  const DB = { regions: [], categories: [], classes: [], habitats: [], animals: [], sign_activities: [], sign_age: [], sign_count_ranges: [], generated: '' };
  // ids may come from the xlsx as numbers and from data-* attributes as strings: key maps by String(id)
  class IdMap extends Map { get(k) { return super.get(String(k)); } set(k, v) { return super.set(String(k), v); } has(k) { return super.has(String(k)); } }
  const catById = new IdMap(), classById = new IdMap(), animalById = new IdMap(), actById = new IdMap(), ageById = new IdMap();
  function loadDbObject(obj) {
    if (!obj || !Array.isArray(obj.classes)) return false;
    for (const k of Object.keys(DB)) DB[k] = obj[k] || (k === 'generated' ? '' : []);
    catById.clear(); DB.categories.forEach((c) => catById.set(c.id, c));
    classById.clear(); DB.classes.forEach((c) => classById.set(c.id, c));
    animalById.clear(); DB.animals.forEach((a) => animalById.set(a.id, a));
    actById.clear(); DB.sign_activities.forEach((a) => actById.set(a.id, a));
    ageById.clear(); DB.sign_age.forEach((a) => ageById.set(a.id, a));
    return true;
  }
  loadDbObject(window.HABITAT_DB);
  function showVersion() {
    const g = DB.generated ? new Date(DB.generated) : null;
    $('verLabel').textContent = `v${APP_VERSION}` + (g && !isNaN(g) ? ` · ${t('db_short')} ${pad(g.getDate())}.${pad(g.getMonth() + 1)}.${g.getFullYear()}` : '');
  }
  // The app starts from the cached habitats.js (fast), then checks the network in the background and hot-swaps.
  let dbCheckAt = 0;
  async function refreshHabitatDb(force) {
    if (!navigator.onLine || (!force && Date.now() - dbCheckAt < 30 * 60000)) return;
    dbCheckAt = Date.now();
    try {
      const res = await fetch('habitats.js?ts=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const txt = await res.text();
      const obj = new Function('window', txt + '; return window.HABITAT_DB;')({});
      if (!obj || !Array.isArray(obj.classes)) return;
      if (obj.generated && obj.generated === DB.generated) return;
      loadDbObject(obj);
      putMeta('habitats_js', txt);
      if (region && !DB.regions.some((r) => r.id === region)) { region = ''; lsDel('region'); }
      fillClasses(); showVersion();
      setStatus(t('db_updated', { d: $('verLabel').textContent }));
    } catch (_) {}
  }
  async function loadStoredDb() {
    try {
      const txt = await getMeta('habitats_js');
      if (!txt) return;
      const obj = new Function('window', txt + '; return window.HABITAT_DB;')({});
      if (obj && obj.generated && (!DB.generated || obj.generated > DB.generated)) loadDbObject(obj);
    } catch (_) {}
  }
  window.addEventListener('online', () => refreshHabitatDb(true));
  let region = lsGet('region') || '';
  if (region && !DB.regions.some((r) => r.id === region)) region = '';
  const regionById = (id) => DB.regions.find((r) => r.id === id);
  const L = (o) => (o ? (lang === 'zh' && o.zh ? o.zh : o.ru) : '');
  // habitat option: { value, cls, type, rec } — class-level entries plus region types
  function habitatOptions(rid) {
    const out = [];
    for (const c of DB.classes) {
      const rec = DB.habitats.find((h) => h.region === rid && h.class === c.id && h.type == null) || null;
      const types = DB.habitats.filter((x) => x.region === rid && x.class === c.id && x.type != null);
      if (!rec && !types.length) continue;
      if (rec) out.push({ value: `c${c.id}`, cls: c, type: null, rec });
      for (const h of types) out.push({ value: `t${c.id}_${h.type}`, cls: c, type: h.type, rec: h });
    }
    out.push({ value: 'c0', cls: { id: 0, cat: 0, ru: t('hab_other'), zh: t('hab_other') }, type: null, rec: null, other: true });
    return out;
  }
  const habitatByValue = (rid, v) => habitatOptions(rid).find((o) => o.value === v) || null;
  function habValueOf(p) {
    if (p.class_code === '' || p.class_code == null) return p.type_ru ? 'c0' : '';
    return p.type_id !== '' && p.type_id != null ? `t${p.class_code}_${p.type_id}` : `c${p.class_code}`;
  }
  // habitat fields of a point record from (region, option)
  function habFields(rid, o) {
    const cls = o && !o.other ? o.cls : null, cat = cls ? catById.get(cls.cat) : null, rg = regionById(rid);
    return {
      region_id: rid || '', region_ru: rg ? rg.ru : '', region_zh: rg ? rg.zh : '',
      cat_id: cat ? cat.id : '', cat_ru: cat ? cat.ru : '', cat_zh: cat ? cat.zh : '',
      class_code: cls ? String(cls.id) : '', class_id: cls ? cls.id : '', class_ru: cls ? cls.ru : '', class_zh: cls ? cls.zh : '',
      type_id: o && o.type != null ? o.type : '', type_ru: o && o.rec ? (o.rec.ru || '') : (o && o.other ? tr('hab_other') : ''), type_zh: o && o.rec ? (o.rec.zh || '') : ''
    };
  }
  function className(p) {
    if (p.type_ru || p.type_zh) return (lang === 'zh' && p.type_zh) || p.type_ru || p.type_zh;
    if (p.class_ru || p.class_zh) return (lang === 'zh' && p.class_zh) || p.class_ru || p.class_zh;
    return p.class_en || '';
  }
  function habitatCode(p) { return p.type_id !== '' && p.type_id != null ? `${p.class_code}.${p.type_id}` : (p.class_code || ''); }
  function regionsAt(lon, lat) {
    const hits = DB.regions.filter((r) => r.bbox && r.bbox.every((v) => v != null) && lon >= r.bbox[0] && lon <= r.bbox[2] && lat >= r.bbox[1] && lat <= r.bbox[3]);
    hits.sort((p, q) => Math.hypot(lon - (p.bbox[0] + p.bbox[2]) / 2, lat - (p.bbox[1] + p.bbox[3]) / 2) - Math.hypot(lon - (q.bbox[0] + q.bbox[2]) / 2, lat - (q.bbox[1] + q.bbox[3]) / 2));
    return hits;
  }
  let regionHintDismissed = sessionStorage.getItem('hf_region_dismiss') || '';
  function suggestRegion(pos) {
    const hits = regionsAt(pos.coords.longitude, pos.coords.latitude);
    if (!hits.length) return;
    const best = hits[0];
    if (best.id === region) { $('regionHint').classList.add('hidden'); return; }
    if (!region) { setRegion(best.id); setStatus(t('region_auto', { r: L(best) })); return; }
    if (regionHintDismissed === best.id) return;
    $('regionHintText').textContent = t('region_suggest', { r: L(best) });
    $('regionHint').dataset.region = best.id;
    $('regionHint').classList.remove('hidden');
  }
  function setRegion(id) {
    region = id; lsSet('region', id);
    $('region').value = id; $('regionHint').classList.add('hidden');
    fillClasses();
  }
  $('regionYes').addEventListener('click', () => setRegion($('regionHint').dataset.region));
  $('regionNo').addEventListener('click', () => { regionHintDismissed = $('regionHint').dataset.region; sessionStorage.setItem('hf_region_dismiss', regionHintDismissed); $('regionHint').classList.add('hidden'); });
  $('region').addEventListener('change', () => setRegion($('region').value));

  // ---------- compass + level ----------
  const RUMBS = [
    { en: 'N', ru: 'С', zh: '北' }, { en: 'NE', ru: 'СВ', zh: '东北' }, { en: 'E', ru: 'В', zh: '东' }, { en: 'SE', ru: 'ЮВ', zh: '东南' },
    { en: 'S', ru: 'Ю', zh: '南' }, { en: 'SW', ru: 'ЮЗ', zh: '西南' }, { en: 'W', ru: 'З', zh: '西' }, { en: 'NW', ru: 'СЗ', zh: '西北' }
  ];
  function rumbOf(h) { return RUMBS[Math.round(((h % 360) + 360) % 360 / 45) % 8]; }
  const rumbLabel = (r) => (lang === 'zh' ? r.zh : r.ru);
  let heading = null, headingAt = 0, compassOn = false;
  const D2R = Math.PI / 180;
  function backHeading(alpha, beta, gamma) {
    const x = (beta || 0) * D2R, y = (gamma || 0) * D2R, z = (alpha || 0) * D2R;
    const cX = Math.cos(x), cY = Math.cos(y), cZ = Math.cos(z), sX = Math.sin(x), sY = Math.sin(y), sZ = Math.sin(z);
    const Vx = -cZ * sY - sZ * sX * cY, Vy = -sZ * sY + cZ * sX * cY;
    let h = Math.atan(Vx / Vy);
    if (Vy < 0) h += Math.PI; else if (Vx < 0) h += 2 * Math.PI;
    return h / D2R;
  }
  function onOrient(e) {
    let h = null;
    if (typeof e.webkitCompassHeading === 'number' && !isNaN(e.webkitCompassHeading)) h = e.webkitCompassHeading; // iOS
    else if (e.alpha != null && (e.absolute || e.type === 'deviceorientationabsolute')) h = backHeading(e.alpha, e.beta, e.gamma);
    if (h == null) return;
    heading = ((h % 360) + 360) % 360; headingAt = Date.now();
    scheduleCamUi();
  }
  // Level: "up" unit vector in device coordinates from beta/gamma (W3C DeviceOrientation, Z-X'-Y'').
  // Camera (back) axis is -Z: pitch = asin(-u_z) (0 = horizontal, -90 = straight down); roll = horizon tilt in the frame.
  let tilt = null, tiltAt = 0; // { pitch, roll, ux, uy, uz }
  function onTilt(e) {
    if (e.beta == null || e.gamma == null) return;
    const b = e.beta * D2R, g = e.gamma * D2R;
    const ux = -Math.cos(b) * Math.sin(g), uy = Math.sin(b), uz = Math.cos(b) * Math.cos(g);
    const p = Math.asin(Math.max(-1, Math.min(1, -uz))) / D2R;
    let r = Math.atan2(ux, uy) / D2R; r -= 90 * Math.round(r / 90); // landscape-held phone: tilt from the nearest side
    const k = 0.35;
    if (!tilt || Date.now() - tiltAt > 1000) tilt = { pitch: p, roll: r, ux, uy, uz };
    else { tilt.pitch += k * (p - tilt.pitch); tilt.roll += k * (r - tilt.roll); tilt.ux += k * (ux - tilt.ux); tilt.uy += k * (uy - tilt.uy); tilt.uz += k * (uz - tilt.uz); }
    tiltAt = Date.now();
    scheduleCamUi();
  }
  const freshTilt = () => (tilt && Date.now() - tiltAt < 3000 ? { pitch: tilt.pitch, roll: tilt.roll, nadir: Math.acos(Math.max(-1, Math.min(1, tilt.uz))) / D2R } : null);
  function viewOf(pitch) {
    if (pitch == null) return '';
    if (Math.abs(pitch) <= VIEW_H_MAX) return 'h';
    if (pitch <= VIEW_DOWN_MAX) return 'down';
    if (pitch >= VIEW_UP_MIN) return 'up';
    return 'obl';
  }
  async function startCompass() {
    if (compassOn) return;
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') await DeviceOrientationEvent.requestPermission();
    } catch (_) {}
    if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrient, true);
    window.addEventListener('deviceorientation', onOrient, true);
    window.addEventListener('deviceorientation', onTilt, true);
    compassOn = true;
    $('compassState').textContent = `${t('compass')}: …`;
  }
  let camUiRaf = 0;
  function scheduleCamUi() { if (!camUiRaf) camUiRaf = requestAnimationFrame(() => { camUiRaf = 0; updateCompassUi(); }); }
  function updateCompassUi() {
    $('compassState').textContent = heading == null ? `${t('compass')}: —` : `${t('compass')}: ${Math.round(heading)}° ${rumbLabel(rumbOf(heading))}`;
    if ($('camModal').classList.contains('hidden')) return;
    if (heading == null) { $('camRumb').firstChild.nodeValue = '—'; $('camRumbSub').textContent = compassOn ? t('cam_wait') : t('cam_none'); }
    else { $('camRumb').firstChild.nodeValue = rumbLabel(rumbOf(heading)); $('camRumbSub').textContent = `${Math.round(heading)}${t('cam_mag')}`; }
    $('roseDial').setAttribute('transform', `rotate(${heading == null ? 0 : -heading} 50 50)`);
    drawCamOverlay(); drawLevel();
  }

  // Camera overlay: vertical lines for the 8 rumbs + frames of photos already taken at this point.
  function drawCamOverlay() {
    const svg = $('camOverlay');
    const W = svg.clientWidth || window.innerWidth, H = svg.clientHeight || window.innerHeight;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    if (heading == null) { svg.innerHTML = ''; return; }
    const pxPerDeg = W / CAM_FOV_H;
    const diff = (a) => ((a - heading + 540) % 360) - 180;
    let s = '';
    const taken = cam.point ? cam.dd.photos.filter((x) => x.point_id === cam.point.id && x.heading_deg != null && x.view !== 'down') : [];
    taken.forEach((ph, i) => {
      const d = diff(ph.heading_deg);
      if (Math.abs(d) > CAM_FOV_H + 5) return;
      const cx = W / 2 + d * pxPerDeg, half = W / 2, inset = 135 + (i % 5) * 14;
      const x1 = Math.max(2, cx - half), x2 = Math.min(W - 2, cx + half);
      if (x2 - x1 < 4) return;
      s += `<rect x="${x1}" y="${inset}" width="${x2 - x1}" height="${H - inset * 2}" fill="rgba(255,213,79,0.08)" stroke="#ffd54f" stroke-width="2" stroke-dasharray="8 5"/>`;
      s += `<text x="${(x1 + x2) / 2}" y="${inset + 18}" fill="#ffd54f" font-size="14" font-weight="700" text-anchor="middle">${t('ph_no')}${ph.seq} · ${Math.round(ph.heading_deg)}°</text>`;
    });
    for (let k = 0; k < 8; k++) {
      const a = k * 45, d = diff(a);
      if (Math.abs(d) > CAM_FOV_H / 2 + 3) continue;
      const x = W / 2 + d * pxPerDeg;
      const col = k === 0 ? '#e53935' : '#ffffff';
      s += `<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="${col}" stroke-width="${k === 0 ? 3 : 2}" stroke-opacity="0.7"/>`;
      s += `<text x="${x}" y="${H * 0.3}" fill="${col}" font-size="22" font-weight="800" text-anchor="middle" stroke="#000" stroke-width="0.6">${rumbLabel(RUMBS[k])}</text>`;
      s += `<text x="${x}" y="${H * 0.3 + 20}" fill="#fff" font-size="13" text-anchor="middle" stroke="#000" stroke-width="0.4">${a}°</text>`;
    }
    svg.innerHTML = s;
  }
  // Level: moving horizon line vs fixed centre ticks (habitat), bubble (looking down at a track).
  function viewLabel(v, ru) { const f = ru ? tr : t; return v ? f('view_' + v) : f('view_none'); }
  function drawLevel() {
    const svg = $('camLevel');
    const W = svg.clientWidth || window.innerWidth, H = svg.clientHeight || window.innerHeight;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const tl = freshTilt();
    const badge = $('camView');
    if (!tl) { svg.innerHTML = ''; badge.textContent = t('lvl_none'); badge.className = 'viewbadge'; return; }
    const v = viewOf(tl.pitch), cx = W / 2, cy = H / 2;
    let s = '', ok = false;
    if (v === 'down') {
      const R = Math.min(W, H) * 0.17, k = R / Math.sin(20 * D2R);
      let bx = tilt.ux * k, by = -tilt.uy * k; const m = Math.hypot(bx, by); if (m > R * 1.3) { bx *= R * 1.3 / m; by *= R * 1.3 / m; }
      ok = tl.nadir <= LVL_NADIR_OK;
      const col = ok ? '#66bb6a' : '#ffd54f';
      s += `<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="#fff" stroke-opacity=".8" stroke-width="2"/><circle cx="${cx}" cy="${cy}" r="${R * 0.28}" fill="none" stroke="#fff" stroke-opacity=".8" stroke-width="2"/>`;
      s += `<line x1="${cx - R * 1.15}" y1="${cy}" x2="${cx - R * 0.35}" y2="${cy}" stroke="#fff" stroke-opacity=".6"/><line x1="${cx + R * 0.35}" y1="${cy}" x2="${cx + R * 1.15}" y2="${cy}" stroke="#fff" stroke-opacity=".6"/>`;
      s += `<circle cx="${cx + bx}" cy="${cy + by}" r="${R * 0.22}" fill="${col}" fill-opacity=".75" stroke="#000" stroke-opacity=".5"/>`;
      badge.textContent = `${t('view_down')} · ${t('lvl_dev')} ${Math.round(tl.nadir)}°`;
    } else {
      const ang = Math.atan2(tilt.ux, tilt.uy) / D2R;
      const dy = Math.max(-H / 2, Math.min(H / 2, tl.pitch * (H / 65)));
      ok = v === 'h' && Math.abs(tl.roll) <= LVL_ROLL_OK && Math.abs(tl.pitch) <= 3;
      const col = ok ? '#66bb6a' : (Math.abs(tl.roll) <= LVL_ROLL_OK ? '#9ccc65' : '#ffd54f');
      s += `<line x1="${cx - 70}" y1="${cy}" x2="${cx - 30}" y2="${cy}" stroke="#fff" stroke-width="3"/><line x1="${cx + 30}" y1="${cy}" x2="${cx + 70}" y2="${cy}" stroke="#fff" stroke-width="3"/>`;
      s += `<g transform="translate(${cx} ${cy + dy}) rotate(${ang})"><line x1="${-W}" y1="0" x2="${W}" y2="0" stroke="${col}" stroke-width="2.5" stroke-dasharray="${ok ? '0' : '14 8'}"/></g>`;
      const sp = (x) => (x > 0 ? '+' : '') + Math.round(x);
      badge.textContent = `${viewLabel(v)} · ${t('lvl_pitch')} ${sp(tl.pitch)}° · ${t('lvl_roll')} ${Math.abs(Math.round(tl.roll))}°`;
    }
    badge.className = 'viewbadge' + (ok ? ' ok' : '');
    svg.innerHTML = s;
  }

  // ---------- map ----------
  const pointSource = new ol.source.Vector();
  const trackSource = new ol.source.Vector();
  const posSource = new ol.source.Vector();
  const ptStyles = new Map();
  function pointStyle(f) {
    const p = f.get('point'), key = `${p.point_no}|${p.coords_edited ? 1 : 0}|${p.signs && p.signs.length ? 1 : 0}|${p.snow ? 1 : 0}`;
    if (!ptStyles.has(key)) {
      ptStyles.set(key, new ol.style.Style({
        image: new ol.style.Circle({ radius: 10, fill: new ol.style.Fill({ color: p.snow ? '#42a5f5' : p.signs && p.signs.length ? '#8d6e63' : '#43a047' }), stroke: new ol.style.Stroke({ color: p.coords_edited ? '#ffd54f' : '#ffffff', width: 2 }) }),
        text: new ol.style.Text({ text: String(p.point_no ?? ''), font: 'bold 10px system-ui,sans-serif', fill: new ol.style.Fill({ color: '#fff' }) })
      }));
    }
    return ptStyles.get(key);
  }
  const trackStyle = new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#1976d2', width: 3 }) });
  const posStyle = (f) => f.get('kind') === 'acc'
    ? new ol.style.Style({ fill: new ol.style.Fill({ color: 'rgba(25,118,210,0.15)' }), stroke: new ol.style.Stroke({ color: 'rgba(25,118,210,0.6)', width: 1 }) })
    : new ol.style.Style({ image: new ol.style.Circle({ radius: 6, fill: new ol.style.Fill({ color: '#1976d2' }), stroke: new ol.style.Stroke({ color: '#ffffff', width: 2 }) }) });

  const OSM_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const SAT_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const TDT_URL = (layer) => `https://t0.tianditu.gov.cn/DataServer?T=${layer}&x={x}&y={y}&l={z}&tk={tk}`;
  let tdtKey = lsGet('tdtkey') || '';
  const tdtUrl = (layer) => TDT_URL(layer).replace('{tk}', tdtKey);
  const osmSrc = new ol.source.OSM({ url: OSM_URL, crossOrigin: 'anonymous' });
  const satSrc = new ol.source.XYZ({ url: SAT_URL, attributions: 'Imagery © Esri, Maxar, Earthstar Geographics', maxZoom: 19, crossOrigin: 'anonymous' });
  const osmLayer = new ol.layer.Tile({ source: osmSrc });
  const satLayer = new ol.layer.Tile({ visible: false, source: satSrc });
  const tdtSrc = (layer) => new ol.source.XYZ({ url: tdtUrl(layer), attributions: '© 天地图 GS(2024)1140号', maxZoom: 18 });
  const tdtVecLayer = new ol.layer.Tile({ visible: false, source: tdtSrc('vec_w') });
  const tdtCvaLayer = new ol.layer.Tile({ visible: false, source: tdtSrc('cva_w') });
  const tdtImgLayer = new ol.layer.Tile({ visible: false, source: tdtSrc('img_w') });
  const tdtCiaLayer = new ol.layer.Tile({ visible: false, source: tdtSrc('cia_w') });
  const PC_WC2021 = '940d56fc80d1d9dc292442a5ab8bcfee';
  const LC_DEFS = {
    wc: { name: 'ESA WorldCover 2021, 10 m', minZoom: 8, years: null,
      attr: '© ESA WorldCover 2021 (Copernicus Sentinel data) · Microsoft Planetary Computer',
      url: (z, x, y) => `https://planetarycomputer.microsoft.com/api/data/v1/mosaic/${PC_WC2021}/tiles/WebMercatorQuad/${z}/${x}/${y}@1x.png?collection=esa-worldcover&assets=map&colormap_name=esa-worldcover`,
      legend: [[10, '#006400', 'Древесный покров', '树木覆盖'], [20, '#ffbb22', 'Кустарники', '灌木地'], [30, '#ffff4c', 'Травянистая растительность', '草地'],
        [40, '#f096ff', 'Пашни', '耕地'], [50, '#fa0000', 'Застройка', '建成区'], [60, '#b4b4b4', 'Голые / редкая растительность', '裸地/稀疏植被'],
        [70, '#f0f0f0', 'Снег и лёд', '雪和冰'], [80, '#0064c8', 'Постоянные водоёмы', '永久性水体'], [90, '#0096a0', 'Травяные водно-болотные угодья', '草本湿地'],
        [95, '#00cf75', 'Мангры', '红树林'], [100, '#fae6a0', 'Мхи и лишайники', '苔藓和地衣']] },
    esri: { name: 'Esri Sentinel-2 Land Cover, 10 m', minZoom: 0, years: [2017, 2025], defYear: 2025,
      attr: '© Esri, Impact Observatory, Microsoft (Sentinel-2 10 m Land Cover)',
      url: null,
      legend: [[1, '#1a5bab', 'Вода', '水体'], [2, '#358221', 'Деревья', '树木'], [4, '#87d19e', 'Затапливаемая растительность', '淹没植被'],
        [5, '#ffdb5c', 'Пашни', '耕地'], [7, '#ed022a', 'Застройка', '建成区'], [8, '#ede9e4', 'Голые земли', '裸地'],
        [9, '#f2faff', 'Снег и лёд', '雪和冰'], [10, '#c8c8c8', 'Облака', '云'], [11, '#efcfa8', 'Луга и пастбища', '草地/牧场']] },
    modis: { name: 'MODIS MCD12Q1 IGBP, 500 m', minZoom: 0, maxNative: 8, years: [2001, 2024], defYear: 2024,
      attr: 'NASA GIBS / MODIS MCD12Q1',
      url: (z, x, y, yr) => `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Combined_L3_IGBP_Land_Cover_Type_Annual/default/${yr}-01-01/GoogleMapsCompatible_Level8/${z}/${y}/${x}.png`,
      legend: [[1, '#218a21', 'Вечнозелёные хвойные леса', '常绿针叶林'], [2, '#31cc31', 'Вечнозелёные широколиственные леса', '常绿阔叶林'],
        [3, '#98cc31', 'Лиственные хвойные леса', '落叶针叶林'], [4, '#96fa96', 'Лиственные широколиственные леса', '落叶阔叶林'],
        [5, '#8dba8d', 'Смешанные леса', '混交林'], [6, '#ba8d8d', 'Густые кустарники', '稠密灌木丛'], [7, '#f5deb3', 'Разреженные кустарники', '稀疏灌木丛'],
        [8, '#daeb9d', 'Лесистые саванны', '木本稀树草原'], [9, '#ffd500', 'Саванны', '稀树草原'], [10, '#f0b967', 'Травяные сообщества', '草地'],
        [11, '#4783b5', 'Постоянные водно-болотные угодья', '永久性湿地'], [12, '#faef73', 'Пашни', '耕地'], [13, '#ff0000', 'Застройка и городские территории', '城市和建成区'],
        [14, '#999356', 'Мозаика пашен и естественной растительности', '耕地/自然植被镶嵌区'], [15, '#ffffff', 'Постоянный снег и лёд', '永久性冰雪'],
        [16, '#bfbfbd', 'Бесплодные земли', '裸地'], [17, '#86cae3', 'Водоёмы', '水体']] }
  };
  const esriGrid = ol.tilegrid.createXYZ({ maxZoom: 19 });
  function esriUrl(tc, yr) {
    const ex = esriGrid.getTileCoordExtent(tc);
    const a = Date.UTC(yr, 0, 1), b = Date.UTC(yr, 11, 31, 23, 59, 59);
    return `https://ic.imagery1.arcgis.com/arcgis/rest/services/Sentinel2_10m_LandCover/ImageServer/exportImage?bbox=${ex.map((v) => v.toFixed(2)).join(',')}&bboxSR=3857&imageSR=3857&size=256,256&format=png&transparent=true&time=${a},${b}&f=image`;
  }
  let lcMode = lsGet('lc'); if (lcMode === '1') lcMode = 'wc'; if (!LC_DEFS[lcMode]) lcMode = 'off';
  let lcOpacity = Number(lsGet('lc_op') || 60);
  const lcYear = (id) => Number(lsGet('lc_year_' + id) || LC_DEFS[id].defYear);
  const lcLayer = new ol.layer.Tile({ visible: false, opacity: lcOpacity / 100 });
  let lcErr = 0, lcOk = 0;
  function makeLcSource() {
    if (lcMode === 'off') return null;
    const d = LC_DEFS[lcMode], yr = d.years ? lcYear(lcMode) : null;
    const src = lcMode === 'esri'
      ? new ol.source.TileImage({ tileGrid: esriGrid, tileUrlFunction: (tc) => esriUrl(tc, yr), attributions: d.attr })
      : new ol.source.XYZ({ tileUrlFunction: (tc) => d.url(tc[0], tc[1], tc[2], yr), maxZoom: d.maxNative || 19, attributions: d.attr });
    src.on('tileloaderror', () => { lcErr++; showLcState(); });
    src.on('tileloadend', () => { lcOk++; showLcState(); });
    return src;
  }
  function showLcState() {
    if (lcMode === 'off') { $('lcState').textContent = ''; return; }
    let z = 15; try { z = map.getView().getZoom(); } catch (e) { /* map not ready */ }
    $('lcState').textContent = z < LC_DEFS[lcMode].minZoom ? t('lc_zoom_in') : (lcErr > 0 && lcOk === 0 ? t('lc_fail') : '');
  }
  function renderLcLegend() {
    if (lcMode === 'off') return;
    const d = LC_DEFS[lcMode];
    $('lcTitle').textContent = d.name;
    const ys = $('lcYear');
    if (d.years) {
      const cur = lcYear(lcMode); let o = '';
      for (let y = d.years[1]; y >= d.years[0]; y--) o += `<option value="${y}"${y === cur ? ' selected' : ''}>${y}</option>`;
      ys.innerHTML = o; ys.classList.remove('hidden');
    } else ys.classList.add('hidden');
    $('lcLegend').innerHTML = d.legend.map(([v, c, ru, zh]) => `<div><i style="background:${c}"></i><span>${v} ${lang === 'zh' ? zh : ru}</span></div>`).join('');
    $('lcLegend').classList.toggle('collapsed', lsGet('lc_leg') === '0');
    $('lcLegendToggle').textContent = lsGet('lc_leg') === '0' ? '▸' : '▾';
  }
  function applyLc() {
    lcErr = 0; lcOk = 0;
    lcLayer.setSource(makeLcSource());
    lcLayer.setMinZoom(lcMode === 'off' ? 0 : LC_DEFS[lcMode].minZoom);
    lcLayer.setVisible(lcMode !== 'off');
    $('lcToggle').classList.toggle('active', lcMode !== 'off');
    document.querySelectorAll('#lcMenu button').forEach((b) => b.classList.toggle('active', b.dataset.lc === lcMode));
    $('lcPanel').classList.toggle('hidden', lcMode === 'off'); $('lcOpacity').value = lcOpacity; renderLcLegend(); showLcState();
  }
  const BASEMAPS = ['osm', 'sat', 'tdt_vec', 'tdt_img'];
  let basemap = lsGet('basemap') || 'osm';
  if (!BASEMAPS.includes(basemap)) basemap = 'osm';
  function refreshTdtSources() {
    tdtVecLayer.setSource(tdtSrc('vec_w')); tdtCvaLayer.setSource(tdtSrc('cva_w'));
    tdtImgLayer.setSource(tdtSrc('img_w')); tdtCiaLayer.setSource(tdtSrc('cia_w'));
  }
  function applyBasemap() {
    osmLayer.setVisible(basemap === 'osm'); satLayer.setVisible(basemap === 'sat');
    tdtVecLayer.setVisible(basemap === 'tdt_vec'); tdtCvaLayer.setVisible(basemap === 'tdt_vec');
    tdtImgLayer.setVisible(basemap === 'tdt_img'); tdtCiaLayer.setVisible(basemap === 'tdt_img');
    $('baseToggle').textContent = t('bm_' + basemap);
    $('baseToggle').classList.toggle('active', basemap !== 'osm');
    document.querySelectorAll('#baseMenu button').forEach((b) => b.classList.toggle('active', b.dataset.bm === basemap));
  }
  function setBasemap(bm) {
    if (bm.startsWith('tdt') && !tdtKey) { setStatus(t('tdt_nokey'), true); showQr(); return; }
    basemap = bm; lsSet('basemap', bm); applyBasemap(); prefetchTiles(true);
  }
  const map = new ol.Map({
    target: 'map',
    layers: [osmLayer, satLayer, tdtVecLayer, tdtCvaLayer, tdtImgLayer, tdtCiaLayer, lcLayer, new ol.layer.Vector({ source: trackSource, style: trackStyle }), new ol.layer.Vector({ source: posSource, style: posStyle }), new ol.layer.Vector({ source: pointSource, style: pointStyle })],
    view: new ol.View({ center: ol.proj.fromLonLat([124.5, 52.0]), zoom: 8 }),
    controls: ol.control.defaults.defaults({ rotate: false, zoom: false }).extend([new ol.control.ScaleLine({ units: 'metric', minWidth: 70 })])
  });
  $('baseToggle').addEventListener('click', () => { $('lcMenu').classList.add('hidden'); $('baseMenu').classList.toggle('hidden'); });
  $('lcToggle').addEventListener('click', () => { $('baseMenu').classList.add('hidden'); $('lcMenu').classList.toggle('hidden'); });
  document.querySelectorAll('#lcMenu button').forEach((b) => b.addEventListener('click', () => {
    $('lcMenu').classList.add('hidden'); lcMode = b.dataset.lc; lsSet('lc', lcMode); applyLc();
  }));
  $('lcYear').addEventListener('change', () => { lsSet('lc_year_' + lcMode, $('lcYear').value); applyLc(); });
  $('lcOpacity').addEventListener('input', () => { lcOpacity = Number($('lcOpacity').value); lsSet('lc_op', String(lcOpacity)); lcLayer.setOpacity(lcOpacity / 100); });
  $('lcLegendToggle').addEventListener('click', () => { lsSet('lc_leg', lsGet('lc_leg') === '0' ? '1' : '0'); renderLcLegend(); });
  map.getView().on('change:resolution', showLcState);
  applyLc();
  document.querySelectorAll('#baseMenu button').forEach((b) => b.addEventListener('click', () => { $('baseMenu').classList.add('hidden'); setBasemap(b.dataset.bm); }));
  $('zoomIn').addEventListener('click', () => map.getView().animate({ zoom: map.getView().getZoom() + 1, duration: 200 }));
  $('zoomOut').addEventListener('click', () => map.getView().animate({ zoom: map.getView().getZoom() - 1, duration: 200 }));
  $('centerMe').addEventListener('click', () => {
    if (!lastFix) { setStatus(t('no_gps'), true); return; }
    map.getView().animate({ center: ol.proj.fromLonLat([lastFix.coords.longitude, lastFix.coords.latitude]), zoom: Math.max(map.getView().getZoom(), 16), duration: 300 });
  });

  const popupEl = $('popup');
  const popup = new ol.Overlay({ element: popupEl, positioning: 'bottom-center', stopEvent: true });
  map.addOverlay(popup);
  map.on('singleclick', (evt) => {
    let hit = null;
    map.forEachFeatureAtPixel(evt.pixel, (f) => { if (f.get('point')) { hit = f; return true; } }, { hitTolerance: 8 });
    if (!hit) { popupEl.classList.add('hidden'); return; }
    const p = hit.get('point');
    const nph = V.photos.filter((x) => x.point_id === p.id).length, ns = (p.signs || []).length;
    popupEl.innerHTML = `<b>${t('pt_no')}${p.point_no} · ${esc(habitatCode(p))}</b><br>${esc(className(p))}<br>${esc(p.time_local)}${p.description ? '<br><i>' + esc(p.description) + '</i>' : ''}${nph ? `<br>📷 ${nph}` : ''}${ns ? ` · 🐾 ${ns}` : ''}${p.snow ? ` · ❄️ ${esc(t('snow_title'))}` : ''}<br><button type="button" class="popbtn">✎ ${esc(t('edit'))}</button>`;
    popupEl.querySelector('.popbtn').addEventListener('click', () => { popupEl.classList.add('hidden'); openEdit(p.id); });
    if (V === T) { $('photoPoint').value = String(p.id); refreshPhotoUi(); }
    popupEl.classList.remove('hidden');
    popup.setPosition(hit.getGeometry().getCoordinates());
  });

  function pointFeature(p) { const f = new ol.Feature(new ol.geom.Point(ol.proj.fromLonLat([p.longitude, p.latitude]))); f.set('point', p); return f; }
  function redrawPoints() {
    pointSource.clear();
    pointSource.addFeatures(V.points.map(pointFeature));
    renderPointList();
  }
  function trackSegments(track) {
    const segs = new Map();
    for (const v of track) { const k = v.seg || 1; if (!segs.has(k)) segs.set(k, []); segs.get(k).push(v); }
    return Array.from(segs.keys()).sort((a, b) => a - b).map((k) => segs.get(k));
  }
  function redrawTrack() {
    trackSource.clear();
    const lines = trackSegments(V.track).filter((s) => s.length >= 2).map((s) => s.map((v) => ol.proj.fromLonLat([v.longitude, v.latitude])));
    if (lines.length) trackSource.addFeature(new ol.Feature(new ol.geom.MultiLineString(lines)));
    const nseg = trackSegments(T.track).length;
    $('trackStats').textContent = `${t('track_lbl')}: ${T.track.length}${nseg > 1 ? ` · ${t('seg_lbl')}: ${nseg}` : ''}`;
  }
  function pointLabel(p) { return `${t('pt_no')}${p.point_no} · ${habitatCode(p)} · ${p.time_local}`; }
  function refreshPhotoUi(selectId) {
    const sel = $('photoPoint');
    const prev = selectId != null ? String(selectId) : sel.value;
    sel.innerHTML = '';
    if (!T.points.length) sel.innerHTML = `<option value="">${t('record_first')}</option>`;
    else {
      for (const p of T.points) {
        const o = document.createElement('option'); o.value = String(p.id);
        const n = T.photos.filter((x) => x.point_id === p.id).length;
        o.textContent = pointLabel(p) + (n ? ` · 📷${n}` : ''); sel.appendChild(o);
      }
      sel.value = T.points.some((p) => String(p.id) === prev) ? prev : String(T.points[T.points.length - 1].id);
    }
    $('takePhoto').disabled = !T.points.length;
    const pid = Number(sel.value);
    const nPt = T.photos.filter((x) => x.point_id === pid).length;
    $('photoCount').textContent = `${t('photos_today')}: ${T.photos.length}${T.points.length ? ` · ${t('photos_point')}: ${nPt}` : ''}`;
  }
  $('photoPoint').addEventListener('change', () => refreshPhotoUi());

  function drawPosition(pos) {
    posSource.clear();
    const c = ol.proj.fromLonLat([pos.coords.longitude, pos.coords.latitude]);
    if (pos.coords.accuracy) { const acc = new ol.Feature(new ol.geom.Circle(c, pos.coords.accuracy)); acc.set('kind', 'acc'); posSource.addFeature(acc); }
    const dot = new ol.Feature(new ol.geom.Point(c)); dot.set('kind', 'pos'); posSource.addFeature(dot);
  }

  // ---------- days and point list ----------
  let daysCache = [];
  async function refreshDays() {
    if (!observer) return;
    daysCache = await listDays(observer);
    if (!daysCache.includes(T.day)) daysCache.unshift(T.day);
    const sel = $('daySel');
    sel.innerHTML = daysCache.map((d) => `<option value="${d}">${d === T.day ? t('today') + ' · ' : ''}${d}</option>`).join('');
    sel.value = V.day;
  }
  async function loadDayData(dk) {
    const dd = emptyDay(dk);
    [dd.points, dd.track, dd.photos] = await Promise.all([dbGetDay('points', observer, dk), dbGetDay('track', observer, dk), dbGetDay('photos', observer, dk)]);
    return dd;
  }
  const dataOf = (dk) => (dk === T.day ? T : dk === V.day ? V : null);
  async function viewDay(dk) {
    popupEl.classList.add('hidden');
    V = dk === T.day ? T : await loadDayData(dk);
    $('daySel').value = dk;
    $('dayBanner').classList.toggle('hidden', V === T);
    $('dayBanner').textContent = V === T ? '' : t('day_past', { d: dk });
    redrawPoints(); redrawTrack();
    if (V !== T) {
      const fs = pointSource.getFeatures().concat(trackSource.getFeatures());
      if (fs.length) { let ex = ol.extent.boundingExtent([]); fs.forEach((f) => { ex = ol.extent.extend(ex, f.getGeometry().getExtent()); }); map.getView().fit(ol.extent.buffer(ex, 200), { maxZoom: 16, padding: [30, 30, 30, 30], duration: 300 }); }
    }
  }
  $('daySel').addEventListener('change', () => viewDay($('daySel').value));
  function signsShort(p) {
    return (p.signs || []).map((s) => { const a = animalById.get(s.animal_id); return a ? L(a) : s.animal_id; }).filter((v, i, arr) => arr.indexOf(v) === i).join(', ');
  }
  function renderPointList() {
    const box = $('ptList');
    $('pointCount').textContent = `${V === T ? t('points_today') : t('points_day')}: ${V.points.length}`;
    if (!V.points.length) { box.innerHTML = `<p class="tiny">${esc(t('no_points'))}</p>`; return; }
    box.innerHTML = V.points.slice().reverse().map((p) => {
      const nph = V.photos.filter((x) => x.point_id === p.id).length, ss = signsShort(p);
      return `<button type="button" class="ptrow" data-id="${p.id}"><span class="no">${p.point_no}</span><span class="tx"><b>${esc(habitatCode(p) || '—')}</b> ${esc(className(p))}<small>${esc(p.time_local)}${nph ? ` · 📷${nph}` : ''}${ss ? ` · 🐾 ${esc(ss)}` : ''}${p.snow ? ` · ❄️ ${esc(t('snow_title'))}` : ''}${p.description ? ` · ${esc(p.description)}` : ''}${p.coords_edited ? ` · <em>${esc(t('moved'))}</em>` : ''}${p.edited_utc ? ` · ${esc(t('edited'))}` : ''}</small></span><span class="go">✎</span></button>`;
    }).join('');
    box.querySelectorAll('.ptrow').forEach((b) => b.addEventListener('click', () => openEdit(Number(b.dataset.id))));
  }

  // ---------- offline tile prefetch (zoom 10–15, view + 2.5 km around centre), throttled, run when idle ----------
  const tileGrid = ol.tilegrid.createXYZ({ maxZoom: 19 });
  let prefetchRun = 0, prefetchAt = 0, prefetchCenter = null;
  const tileKnown = new Set();
  function prefetchTiles(force) {
    if (!navigator.onLine || !('caches' in window) || !observer) return;
    const center = map.getView().getCenter();
    if (!force && Date.now() - prefetchAt < PREFETCH_MIN_INTERVAL && prefetchCenter && Math.hypot(center[0] - prefetchCenter[0], center[1] - prefetchCenter[1]) < 1000) return;
    prefetchAt = Date.now(); prefetchCenter = center;
    idle(() => runPrefetch(center), 4000);
  }
  async function runPrefetch(center) {
    const my = ++prefetchRun;
    const view = map.getView();
    const lat = ol.proj.toLonLat(center)[1];
    const r = PREFETCH_RADIUS_M / Math.cos(lat * D2R);
    const ext = ol.extent.extend(view.calculateExtent(map.getSize()), [center[0] - r, center[1] - r, center[0] + r, center[1] + r]);
    const tpls = basemap.startsWith('tdt') && tdtKey ? [tdtUrl('img_w'), tdtUrl('cia_w'), tdtUrl('vec_w'), tdtUrl('cva_w')] : [OSM_URL, SAT_URL];
    const urls = [];
    for (const z of PREFETCH_ZOOMS) {
      const tr2 = tileGrid.getTileRangeForExtentAndZ(ext, z);
      for (let x = tr2.minX; x <= tr2.maxX; x++) for (let y = tr2.minY; y <= tr2.maxY; y++) {
        for (const tpl of tpls) { const u = tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y); if (!tileKnown.has(u)) urls.push(u); }
      }
    }
    if (urls.length > PREFETCH_MAX) urls.length = PREFETCH_MAX;
    if (!urls.length) return;
    const cache = await caches.open('fp-tiles');
    const missing = [];
    for (const u of urls) { if (my !== prefetchRun) return; if (await cache.match(u)) tileKnown.add(u); else missing.push(u); }
    let done = 0;
    const total = missing.length;
    const show = () => { $('tileState').textContent = total ? t('tiles', { a: done, b: total }) : ''; };
    show();
    const worker = async () => {
      while (missing.length && my === prefetchRun && navigator.onLine) {
        const u = missing.shift();
        try { const res = await fetch(u, { mode: u.includes('tianditu') ? 'no-cors' : 'cors' }); if (res.ok || res.type === 'opaque') { await cache.put(u, res); tileKnown.add(u); } } catch (_) {}
        done++; if (done % 5 === 0 || done === total) show();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (my === prefetchRun) setTimeout(() => { $('tileState').textContent = ''; }, 2500);
  }
  map.on('moveend', () => { if (map.getView().getZoom() >= 9) prefetchTiles(); });
  window.addEventListener('online', () => prefetchTiles(true));

  // ---------- file builders (per day) ----------
  const fileBase = (dk, obs = observer) => `${safeName(obs)}-${fileDate(dayDate(dk))}`;
  const dayDir = (dk, obs = observer) => `${YD_ROOT}/${safeName(obs)}/${fileDate(dayDate(dk))}`;
  function countLabel(s) {
    if (s.count_min == null && s.count_max == null) return '';
    if (s.count_max == null || s.count_min === s.count_max) return String(s.count_min);
    return `${s.count_min}–${s.count_max}`;
  }
  function signText(s, ru) {
    const a = animalById.get(s.animal_id), act = actById.get(s.activity_id), age = ageById.get(s.age_id);
    const nm = a ? (ru || lang !== 'zh' ? a.ru : (a.zh || a.ru)) : s.animal_id;
    const an = act ? (ru || lang !== 'zh' ? act.ru : (act.zh || act.ru)) : (s.activity_id || '');
    const ag = age ? (ru || lang !== 'zh' ? (age.s_ru || age.ru) : (age.s_zh || age.zh || age.ru)) : '';
    const c = countLabel(s);
    return `${nm}: ${an.toLowerCase()}${c ? ' ×' + c : ''}${ag ? ', ' + ag : ''}`;
  }
  const signsSummary = (p, ru) => (p.signs || []).map((s) => signText(s, ru)).join('; ');
  function buildCsv(dd) {
    const header = ['point_no', 'observer', 'date_local', 'time_local', 'datetime_utc', 'region_id', 'region_ru', 'category_id', 'category_ru', 'class_id', 'class_ru', 'class_zh', 'type_id', 'type_ru', 'type_zh', 'habitat_code', 'description', 'latitude', 'longitude', 'altitude_m', 'accuracy_m', 'coords_edited', 'edited_utc', 'n_photos', 'n_signs', 'signs_summary', 'has_snow', 'snow_plan', 'snow_external_id', 'snow_height_mean_cm', 'snow_height_sd_cm', 'snow_mass_mean_g', 'snow_mass_sd_g', 'snow_density_mean_g_cm3', 'snow_density_sd_g_cm3', 'snow_swe_mean_mm', 'snow_swe_sd_mm'];
    const lines = [header.join(',')];
    for (const p of dd.points) {
      const snow = snowMetrics(p.snow);
      lines.push([
        p.point_no, p.observer, p.date_local, p.time_local, p.datetime_utc, p.region_id || '', p.region_ru || '', p.cat_id ?? '', p.cat_ru || '', p.class_id ?? '', p.class_ru || p.class_en || '', p.class_zh || '',
        p.type_id ?? '', p.type_ru || '', p.type_zh || '', habitatCode(p), p.description,
        num(p.latitude, 7), num(p.longitude, 7), num(p.altitude_m, 1), num(p.accuracy_m, 1), p.coords_edited ? 1 : 0, p.edited_utc || '',
        dd.photos.filter((x) => x.point_id === p.id).length, (p.signs || []).length, signsSummary(p, true),
        snow ? 1 : 0, snow ? snow.plan.id : '', snowExternalId(p.snow), snow ? num(snow.heightMean, 2) : '', snow ? num(snow.heightSd, 2) : '',
        snow ? num(snow.massMean, 2) : '', snow ? num(snow.massSd, 2) : '',
        snow ? num(snow.densityMean, 4) : '', snow ? num(snow.densitySd, 4) : '',
        snow ? num(snow.sweMean, 2) : '', snow ? num(snow.sweSd, 2) : ''
      ].map(csvCell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }
  function buildPhotosCsv(dd) {
    const header = ['filename', 'observer', 'date_local', 'point_no', 'photo_seq', 'datetime_utc', 'latitude', 'longitude', 'altitude_m', 'accuracy_m', 'heading_deg_magnetic', 'rumb_en', 'rumb_ru', 'rumb_zh', 'pitch_deg', 'roll_deg', 'view', 'contrast', 'track_length_cm', 'track_width_cm', 'scale_ref', 'scale_px_per_cm', 'width_px', 'height_px', 'region_id', 'habitat_code', 'habitat_ru'];
    const lines = [header.join(',')];
    for (const ph of dd.photos) {
      const p = dd.points.find((x) => x.id === ph.point_id) || {};
      lines.push([
        ph.filename, ph.observer, ph.date_local, p.point_no ?? ph.point_no ?? '', ph.seq, ph.datetime_utc,
        num(ph.latitude, 7), num(ph.longitude, 7), num(ph.altitude_m, 1), num(ph.accuracy_m, 1),
        num(ph.heading_deg, 1), ph.rumb_en || '', ph.rumb_ru || '', ph.rumb_zh || '',
        num(ph.pitch_deg, 1), num(ph.roll_deg, 1), ph.view || '', ph.contrast ? 1 : 0,
        num(ph.track_length_cm, 1), num(ph.track_width_cm, 1), ph.scale_ref || 'none', num(ph.scale_px_per_cm, 2), ph.width_px || '', ph.height_px || '',
        p.region_id || '', habitatCode(p), p.type_ru || p.class_ru || p.class_en || ''
      ].map(csvCell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }
  function buildAnimalsCsv(dd) {
    const header = ['point_no', 'observer', 'date_local', 'time_local', 'latitude', 'longitude', 'region_id', 'habitat_code', 'animal_id', 'animal_ru', 'animal_zh', 'animal_lat', 'activity_id', 'activity_ru', 'activity_zh', 'count_min', 'count_max', 'count_label', 'age_id', 'age_ru', 'note'];
    const lines = [header.join(',')];
    for (const p of dd.points) for (const s of (p.signs || [])) {
      const a = animalById.get(s.animal_id) || {}, act = actById.get(s.activity_id) || {}, age = ageById.get(s.age_id) || {};
      lines.push([p.point_no, p.observer, p.date_local, p.time_local, num(p.latitude, 7), num(p.longitude, 7), p.region_id || '', habitatCode(p),
        s.animal_id, a.ru || '', a.zh || '', a.lat || '', s.activity_id || '', act.ru || '', act.zh || '', s.count_min ?? '', s.count_max ?? '', countLabel(s), s.age_id || '', age.ru || '', s.note || ''
      ].map(csvCell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }
  function buildSnowCsv(dd) {
    const header = ['point_no', 'external_id', 'observer', 'date_local', 'time_local', 'latitude', 'longitude']
      .concat(Array.from({ length: SNOW_HEIGHT_COUNT }, (_, i) => `height_${i + 1}_cm`))
      .concat(Array.from({ length: SNOW_MASS_COUNT }, (_, i) => `mass_${i + 1}_g`))
      .concat(['height_mean_cm', 'height_sd_cm', 'mass_mean_g', 'mass_sd_g', 'density_mean_g_cm3', 'density_sd_g_cm3', 'swe_mean_mm', 'swe_sd_mm']);
    const lines = [header.join(',')];
    for (const p of dd.points) {
      const snow = snowMetrics(p.snow);
      if (!snow) continue;
      lines.push([
        p.point_no, snowExternalId(p.snow), p.observer, p.date_local, p.time_local, num(p.latitude, 7), num(p.longitude, 7),
        ...Array.from({ length: SNOW_HEIGHT_COUNT }, (_, i) => snow.heights[i] == null ? '' : num(snow.heights[i], 1)),
        ...Array.from({ length: SNOW_MASS_COUNT }, (_, i) => snow.masses[i] == null ? '' : num(snow.masses[i], 1)),
        num(snow.heightMean, 2), num(snow.heightSd, 2), num(snow.massMean, 2), num(snow.massSd, 2),
        num(snow.densityMean, 4), num(snow.densitySd, 4), num(snow.sweMean, 2), num(snow.sweSd, 2)
      ].map(csvCell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }
  function buildGpx(dd) {
    const name = `${safeName(observer)} ${dd.day}`;
    let s = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="${APP_NAME}" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${esc(name)}</name><time>${new Date().toISOString()}</time></metadata>\n`;
    for (const p of dd.points) {
      s += `<wpt lat="${p.latitude.toFixed(7)}" lon="${p.longitude.toFixed(7)}">`;
      if (p.altitude_m != null) s += `<ele>${p.altitude_m.toFixed(1)}</ele>`;
      s += `<time>${p.datetime_utc}</time><name>${esc(`${p.point_no} ${habitatCode(p)} ${p.type_ru || p.class_ru || p.class_en || ''}`.trim())}</name>`;
      const snow = snowMetrics(p.snow);
      const snowDesc = snow ? `${t('snow_title')}${snowExternalId(p.snow) ? ' ID ' + snowExternalId(p.snow) : ''}: h ${num(snow.heightMean, 2)}±${num(snow.heightSd, 2)} cm; ρ ${num(snow.densityMean, 4)}±${num(snow.densitySd, 4)} g/cm³; SWE ${num(snow.sweMean, 2)}±${num(snow.sweSd, 2)} mm` : '';
      const desc = [p.description, signsSummary(p, true), snowDesc].filter(Boolean).join(' | ');
      if (desc) s += `<desc>${esc(desc)}</desc>`;
      s += `</wpt>\n`;
    }
    const segs = trackSegments(dd.track);
    if (segs.length) {
      s += `<trk><name>${esc(name)}</name>\n`;
      for (const seg of segs) {
        s += `<trkseg>\n`;
        for (const v of seg) {
          s += `<trkpt lat="${v.latitude.toFixed(7)}" lon="${v.longitude.toFixed(7)}">`;
          if (v.altitude_m != null) s += `<ele>${v.altitude_m.toFixed(1)}</ele>`;
          s += `<time>${v.datetime_utc}</time>`;
          if (v.accuracy_m != null) s += `<hdop>${(v.accuracy_m / 5).toFixed(1)}</hdop>`;
          s += `</trkpt>\n`;
        }
        s += `</trkseg>\n`;
      }
      s += `</trk>\n`;
    }
    return s + `</gpx>\n`;
  }
  const dayFiles = (dd) => {
    const b = fileBase(dd.day, dd.points[0] && dd.points[0].observer || dd.track[0] && dd.track[0].observer || dd.photos[0] && dd.photos[0].observer || observer);
    return [[`${b}.csv`, buildCsv(dd), 'text/csv'], [`${b}.gpx`, buildGpx(dd), 'application/gpx+xml'], [`${b}-photos.csv`, buildPhotosCsv(dd), 'text/csv'], [`${b}-animals.csv`, buildAnimalsCsv(dd), 'text/csv'], [`${b}-snow.csv`, buildSnowCsv(dd), 'text/csv']];
  };
  // OPFS mirror: debounced (the track grows every few seconds)
  let mirrorT = null;
  function mirrorFiles(now) {
    clearTimeout(mirrorT);
    const run = async () => { mirrorT = null; if (!observer) return; for (const [n, txt] of dayFiles(T)) await opfsWrite(n, txt); };
    if (now) run(); else mirrorT = setTimeout(run, 10000);
  }
  async function buildZipBlob(dd) {
    await loadScript('vendor/jszip.min.js');
    const zip = new JSZip();
    for (const [n, txt] of dayFiles(dd)) zip.file(n, txt, { compression: 'DEFLATE' });
    for (const ph of dd.photos) zip.file(`photos/${ph.filename}`, ph.blob, { compression: 'STORE' });
    return zip.generateAsync({ type: 'blob' });
  }
  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
  }

  // ---------- cloud sync (Yandex Disk / Baidu Netdisk) ----------
  // Yandex is always the primary archive; Baidu is an optional second copy.
  let ytoken = lsGet('ytoken') || '';
  let btoken = '', btokenExpires = 0;
  const cloudLabel = (cloud) => t(cloud === 'baidu' ? 'cloud_baidu' : cloud === 'both' ? 'cloud_both' : 'cloud_yandex');
  const baiduUsable = () => !!btoken && (!btokenExpires || Date.now() < btokenExpires);
  const dirtyDays = new Set();
  let dirtyTrack = false, debounceT = null, trackT = null, retryT = null, syncing = false, attempts = 0;
  let lastSync = null, lastError = null;
  async function outboxPut(path, blob) {
    const previous = await S.get(db, 'outbox', path);
    const targets = ['yandex'];
    if (baiduUsable() || previous && previous.targets && previous.targets.includes('baidu')) targets.push('baidu');
    await S.put(db, 'outbox', { path, blob, targets, sent: {}, updated: Date.now() });
  }
  async function outboxDelete(path) {
    const previous = await S.get(db, 'outbox', path);
    const targets = ['yandex'];
    if (baiduUsable() || previous && previous.targets && previous.targets.includes('baidu')) targets.push('baidu');
    await S.put(db, 'outbox', { path, op: 'delete', blob: null, targets, sent: {}, updated: Date.now() });
  }
  async function outboxCount() { try { return await S.count(db, 'outbox'); } catch (_) { return 0; } }
  function queueAge(ts) {
    const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    return mins < 60 ? t('age_min', { n: Math.max(1, mins) }) : t('age_hours', { n: Math.floor(mins / 60) });
  }
  let syncViewSeq = 0;
  async function showSync(extra) {
    const seq = ++syncViewSeq;
    const items = await S.getAll(db, 'outbox').catch(() => []);
    if (seq !== syncViewSeq) return; // a newer progress/status update wins
    const oldest = items.reduce((m, it) => Math.min(m, it.updated || Date.now()), Infinity);
    $('syncStuck').classList.toggle('hidden', !(items.length && Date.now() - oldest >= 6 * 3600000));
    const el = $('syncState');
    if (!ytoken) { el.textContent = t('sync_none', { c: cloudLabel('yandex') }); return; }
    if (extra) { el.textContent = extra; return; }
    const n = items.length;
    if (lastError) el.textContent = lastError;
    else if (n) {
      const pending = t('sync_pending', { n, age: queueAge(oldest) });
      el.textContent = navigator.onLine ? pending : `${t('sync_wait_net')} · ${pending}`;
    } else if (lastSync) el.textContent = t('sync_ok', { c: cloudLabel(baiduUsable() ? 'both' : 'yandex'), t: hm(lastSync) });
    else el.textContent = t('sync_idle', { c: cloudLabel(baiduUsable() ? 'both' : 'yandex') });
  }
  function markDirty(kind, dk) {
    if (kind === 'track') {
      dirtyTrack = true;
      if (!trackT) trackT = setTimeout(() => { trackT = null; flushAndSync(); }, SYNC_TRACK_MS);
    } else {
      dirtyDays.add(dk || T.day);
      clearTimeout(debounceT);
      debounceT = setTimeout(() => { debounceT = null; flushAndSync(); }, SYNC_DEBOUNCE_MS);
    }
    showSync();
  }
  async function enqueueDayFiles(dd, obs = observer) {
    const dir = dayDir(dd.day, obs);
    for (const [n, txt, type] of dayFiles(dd)) await outboxPut(`${dir}/${n}`, new Blob([txt], { type }));
  }
  async function enqueueAllLocalData() {
    // Files queued before Baidu login must acquire the second destination too.
    const queued = await S.getAll(db, 'outbox');
    for (const item of queued) {
      const targets = Array.from(new Set((item.targets || ['yandex']).concat(['baidu'])));
      await S.put(db, 'outbox', Object.assign({}, item, { targets }));
    }
    const keys = new Set();
    for (const store of ['points', 'track', 'photos']) {
      const rows = await S.getAll(db, store);
      for (const row of rows) {
        const key = `${row.observer}|${row.date_local}`;
        if (!keys.has(key)) {
          keys.add(key);
          const dd = emptyDay(row.date_local);
          [dd.points, dd.track, dd.photos] = await Promise.all([
            dbGetDay('points', row.observer, row.date_local),
            dbGetDay('track', row.observer, row.date_local),
            dbGetDay('photos', row.observer, row.date_local)
          ]);
          await enqueueDayFiles(dd, row.observer);
          for (const ph of dd.photos) await outboxPut(`${dayDir(dd.day, row.observer)}/photos/${ph.filename}`, ph.blob);
        }
      }
    }
    registerBgSync(); runSync();
    return keys.size;
  }
  async function flushAndSync() {
    if (dirtyTrack) dirtyDays.add(T.day);
    dirtyTrack = false;
    for (const dk of Array.from(dirtyDays)) {
      dirtyDays.delete(dk);
      const dd = dataOf(dk) || await loadDayData(dk);
      await enqueueDayFiles(dd);
    }
    registerBgSync();
    runSync();
  }
  function registerBgSync() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then((reg) => { if (reg.sync) return reg.sync.register('hf-upload'); }).catch(() => {});
  }
  async function runSync() {
    if (syncing || !ytoken || !db) { showSync(); return; }
    if (!btoken) {
      btoken = (await getMeta('btoken')) || '';
      btokenExpires = (await getMeta('btoken_expires')) || 0;
      showCloudSettings();
    }
    if (!navigator.onLine) { showSync(); return; }
    if (!(await outboxCount())) { showSync(); return; }
    syncing = true; lastError = null;
    try {
      const adapters = [S.yandexAdapter(ytoken)];
      if (baiduUsable()) adapters.push(H32Baidu.createAdapter(btoken, `${H32Baidu.APP_DIR}/${YD_ROOT}`));
      await S.processOutbox(db, adapters, (a, b) => showSync(t('sync_uploading', { c: cloudLabel(baiduUsable() ? 'both' : 'yandex'), a, b })));
      lastSync = Date.now(); attempts = 0;
      if (retryT) { clearTimeout(retryT); retryT = null; }
    } catch (e) {
      const authClouds = e && e.authClouds || [];
      const isAuth = authClouds.length > 0;
      if (e && e.uploaded) { attempts = 0; lastSync = Date.now(); }
      const m = SYNC_BACKOFF_MIN[Math.min(attempts, SYNC_BACKOFF_MIN.length - 1)];
      attempts++;
      const cloud = authClouds.includes('baidu') && !authClouds.includes('yandex') ? 'baidu' : 'yandex';
      lastError = isAuth ? t(cloud === 'baidu' ? 'baidu_auth' : 'sync_auth') : t('sync_err', { c: cloudLabel(baiduUsable() ? 'both' : 'yandex'), e: (e && e.message) || e, m });
      if (!authClouds.includes('baidu') && !(btoken && btokenExpires && Date.now() >= btokenExpires)) { clearTimeout(retryT); retryT = setTimeout(() => { retryT = null; runSync(); }, m * 60000); }
    } finally { syncing = false; showSync(); }
  }
  function showCloudSettings() {
    if (btoken) {
      const days = Math.max(0, Math.ceil((btokenExpires - Date.now()) / 86400000));
      $('baiduTokenState').textContent = t(btokenExpires && btokenExpires <= Date.now() ? 'baidu_expired' : 'baidu_valid', { d: days });
    } else $('baiduTokenState').textContent = t('baidu_not_logged');
  }
  async function initSync() {
    const query = new URLSearchParams(location.search);
    const mk = (location.search + location.hash).match(/[?&#]tk=([^&#]+)/);
    if (mk) { tdtKey = decodeURIComponent(mk[1]); lsSet('tdtkey', tdtKey); refreshTdtSources(); }
    let baiduLoggedIn = false;
    if (query.get('cloud') === 'baidu') {
      try {
        const auth = H32Baidu.readCallback();
        if (auth) {
          btoken = auth.token; btokenExpires = auth.expiresAt;
          await putMeta('btoken', btoken); await putMeta('btoken_expires', btokenExpires);
          baiduLoggedIn = true;
          setStatus(t('baidu_login_ok'));
        }
      } catch (e) {
        lastError = t(e.code === 'state' ? 'baidu_state_error' : 'baidu_login_error', { e: e.message });
        setStatus(lastError, true);
      }
      if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    } else {
      const oauth = new URLSearchParams(location.hash.slice(1));
      if (oauth.get('access_token')) { ytoken = oauth.get('access_token'); lsSet('ytoken', ytoken); }
      if (oauth.has('access_token') || oauth.has('error')) history.replaceState(null, '', location.pathname + location.search);
    }
    const m = query.get('yt');
    if (m || mk) history.replaceState(null, '', location.pathname);
    if (m) { ytoken = m; lsSet('ytoken', ytoken); }
    $('tdtkey').value = tdtKey;
    $('tdtSave').addEventListener('click', () => {
      tdtKey = $('tdtkey').value.trim(); lsSet('tdtkey', tdtKey); refreshTdtSources();
      if (tdtKey) { setStatus(t('tdt_saved')); if (!basemap.startsWith('tdt')) setBasemap('tdt_img'); else applyBasemap(); }
    });
    if (!ytoken) ytoken = (await getMeta('ytoken')) || '';
    if (ytoken) await putMeta('ytoken', ytoken);
    if (!btoken) { btoken = (await getMeta('btoken')) || ''; btokenExpires = (await getMeta('btoken_expires')) || 0; }
    await putMeta('cloud', 'dual');
    lastSync = await getMeta('lastSync');
    $('ytoken').value = ytoken;
    showCloudSettings(); showSync();
    if (baiduLoggedIn) {
      const days = await enqueueAllLocalData();
      if (days) setStatus(t('baidu_backfill', { n: days }));
    }
  }
  $('baiduLogin').addEventListener('click', () => {
    try { location.assign(H32Baidu.authorizeUrl(location.origin + location.pathname + '?cloud=baidu')); }
    catch (e) { $('baiduTokenState').textContent = t('baidu_login_error', { e: e.message }); }
  });
  $('tokenGet').addEventListener('click', () => {
    window.open(`https://oauth.yandex.ru/authorize?response_type=token&client_id=${YD_CLIENT_ID}`, '_blank');
  });
  let qrUrl = '';
  function qrMessage() { return `${t('qr_msg')}\n${qrUrl}`; }
  async function copyText(s) {
    try { await navigator.clipboard.writeText(s); return true; } catch (_) {}
    const ta = document.createElement('textarea'); ta.value = s; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch (_) {}
    ta.remove(); return ok;
  }
  $('qrCopy').addEventListener('click', async () => {
    const ok = await copyText(qrMessage());
    $('qrCopy').textContent = ok ? t('qr_copied') : t('qr_copy_fail');
    setTimeout(() => { $('qrCopy').textContent = t('qr_copy'); }, 2500);
  });
  $('qrShare').addEventListener('click', async () => {
    if (navigator.share) { try { await navigator.share({ title: APP_NAME, text: t('qr_msg'), url: qrUrl }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    const ok = await copyText(qrMessage());
    $('qrShare').textContent = ok ? t('qr_copied') : t('qr_copy_fail');
    setTimeout(() => { $('qrShare').textContent = t('qr_share'); }, 2500);
  });
  async function showQr() {
    const q = [];
    if (ytoken) q.push('yt=' + encodeURIComponent(ytoken));
    if (tdtKey) q.push('tk=' + encodeURIComponent(tdtKey));
    const url = `${location.origin}${location.pathname}${q.length ? '?' + q.join('&') : ''}`;
    qrUrl = url;
    $('qrLink').textContent = ytoken ? url.replace(/yt=.{6}[^&]*/, (m) => m.slice(0, 9) + '…') : url;
    $('syncDetails').open = !ytoken;
    $('qrModal').classList.remove('hidden');
    try {
      await loadScript('vendor/qrcode.js');
      const qr = qrcode(0, 'M'); qr.addData(url); qr.make();
      $('qrBox').innerHTML = qr.createSvgTag({ cellSize: 5, margin: 0, scalable: true });
      $('qrBox').firstChild.style.width = '260px'; $('qrBox').firstChild.style.height = '260px';
    } catch (e) { $('qrBox').textContent = String(e); }
  }
  $('qrTop').addEventListener('click', showQr);
  $('qrClose').addEventListener('click', () => $('qrModal').classList.add('hidden'));
  $('tokenSave').addEventListener('click', async () => {
    ytoken = $('ytoken').value.trim();
    lsSet('ytoken', ytoken);
    await putMeta('ytoken', ytoken);
    lastError = null; attempts = 0;
    setStatus(t('token_saved'));
    if (ytoken && observer) { dirtyDays.add(T.day); flushAndSync(); } else showSync();
  });
  $('syncNow').addEventListener('click', async () => { if (observer) { dirtyDays.add(T.day); if (V !== T) dirtyDays.add(V.day); await flushAndSync(); } });
  $('syncStuckZip').addEventListener('click', () => $('share').click());
  window.addEventListener('online', () => { attempts = 0; showSync(); runSync(); });
  $('syncState').addEventListener('click', () => { attempts = 0; if (retryT) { clearTimeout(retryT); retryT = null; } lastError = null; runSync(); });
  window.addEventListener('offline', () => showSync());
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.type === 'synced') { lastSync = e.data.at || Date.now(); showSync(); } });

  // ---------- geolocation / track (segments: every pause or "New segment" starts a new one) ----------
  let regionCheckAt = 0;
  function onFix(pos) {
    lastFix = pos;
    if (Date.now() - regionCheckAt > 60000) { regionCheckAt = Date.now(); try { suggestRegion(pos); } catch (_) {} }
    const { latitude, longitude, accuracy } = pos.coords;
    $('lat').textContent = latitude.toFixed(6); $('lon').textContent = longitude.toFixed(6);
    const accTxt = accuracy != null ? `±${Math.round(accuracy)} m` : '';
    $('gpsState').textContent = `GPS: ${accTxt}`;
    $('gpsState').style.color = accuracy <= 10 ? '#8be28f' : accuracy <= 30 ? '#ffd54f' : '#ff8a80';
    if (!statusHold || Date.now() > statusHold) setStatus(`${t('pos_acquired')} ${accTxt}`);
    $('record').disabled = false;
    drawPosition(pos);
    if (!firstFixCentered) { firstFixCentered = true; map.getView().animate({ center: ol.proj.fromLonLat([longitude, latitude]), zoom: 16, duration: 400 }); }
    if (tracking) maybeAddVertex(pos);
  }
  let statusHold = 0;
  function onGeoError(err) {
    const msgs = { 1: t('geo_denied'), 2: t('geo_unavail'), 3: t('geo_timeout') };
    setStatus(msgs[err.code] || err.message, err.code !== 3);
    $('gpsState').textContent = t('gps_error'); $('gpsState').style.color = '#ff8a80';
  }
  function startWatch() {
    if (!('geolocation' in navigator)) { setStatus(t('geo_unsupported'), true); return; }
    if (!window.isSecureContext) setStatus(t('https_req'), true);
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = navigator.geolocation.watchPosition(onFix, onGeoError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }
  let vertexBusy = false;
  async function maybeAddVertex(pos) {
    if (vertexBusy) return;
    const now = new Date(pos.timestamp || Date.now());
    if (todayKey(now) !== T.day) { await checkDayRollover(); }
    const c = pos.coords;
    const prev = T.track[T.track.length - 1];
    if (prev && (prev.seg || 1) === curSeg) {
      const dt = (now - new Date(prev.datetime_utc)) / 1000;
      const dd = haversine(prev.latitude, prev.longitude, c.latitude, c.longitude);
      if (dt < TRACK_MIN_SECONDS && dd < TRACK_MIN_METERS) return;
    }
    vertexBusy = true;
    try {
      const v = { observer, date_local: T.day, seg: curSeg, datetime_utc: now.toISOString(), latitude: c.latitude, longitude: c.longitude, altitude_m: c.altitude == null ? null : c.altitude, accuracy_m: c.accuracy == null ? null : c.accuracy };
      v.id = await dbAdd('track', v);
      T.track.push(v);
      if (V === T) redrawTrack(); else $('trackStats').textContent = `${t('track_lbl')}: ${T.track.length}`;
      mirrorFiles();
      markDirty('track');
    } finally { vertexBusy = false; }
  }
  function newSegment() {
    const last = T.track[T.track.length - 1];
    if (last && (last.seg || 1) >= curSeg) curSeg = (last.seg || 1) + 1;
  }
  async function requestWakeLock() {
    try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch (_) { wakeLock = null; }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { if (tracking) requestWakeLock(); checkDayRollover(); runSync(); }
  });
  function setTracking(on) {
    if (on && !tracking) newSegment();
    tracking = on;
    $('trackToggle').textContent = on ? t('track_stop') : t('track_start');
    $('trackToggle').classList.toggle('blue', on);
    $('newSeg').disabled = !on;
    if (on) { requestWakeLock(); if (lastFix) maybeAddVertex(lastFix); }
    else if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  }
  $('newSeg').addEventListener('click', () => { newSegment(); setStatus(t('seg_new', { n: curSeg })); if (lastFix) maybeAddVertex(lastFix); });

  // ---------- day handling ----------
  async function loadToday() {
    const wasViewingToday = V === T;
    T = await loadDayData(todayKey());
    const last = T.track[T.track.length - 1];
    curSeg = last ? (last.seg || 1) + 1 : 1; // app restart = pause: the line does not jump
    if (wasViewingToday || V.day === T.day) V = T;
    refreshPhotoUi();
    $('dateLabel').textContent = T.day;
    $('observerLabel').textContent = `${t('observer_lbl')}: ${observer}`;
    await refreshDays();
    await viewDay(V.day);
    mirrorFiles(true);
    showSync();
  }
  async function checkDayRollover() { if (observer && todayKey() !== T.day) await loadToday(); }
  setInterval(checkDayRollover, 60000);
  // point numbers: own sequence per observer and day, never reused after deletion
  async function nextPointNo(dk) {
    const key = `pno|${observer}|${dk}`;
    const dd = dataOf(dk);
    const maxHere = dd ? dd.points.reduce((m, p) => Math.max(m, p.point_no || 0), 0) : 0;
    const n = Math.max((await getMeta(key)) || 0, maxHere) + 1;
    await putMeta(key, n);
    return n;
  }

  // ---------- UI: language ----------
  function refreshDynamicTexts() {
    applyBasemap(); renderLcLegend(); showLcState();
    if (!lastFix) { $('gpsState').textContent = t('gps_starting'); if (!observer || !$('status').textContent) setStatus(t('wait_gps')); }
    $('trackToggle').textContent = tracking ? t('track_stop') : t('track_start');
    fillClasses(); showVersion(); renderDraftSigns(); renderDraftSnow();
    if (ed) renderEdit();
    if (observer) { $('observerLabel').textContent = `${t('observer_lbl')}: ${observer}`; refreshDays(); redrawPoints(); redrawTrack(); refreshPhotoUi(); showSync(); }
    else { renderPointList(); $('trackStats').textContent = `${t('track_lbl')}: 0`; $('photoCount').textContent = `${t('photos_today')}: 0`; refreshPhotoUi(); showSync(); }
    $('dayBanner').textContent = V === T ? '' : t('day_past', { d: V.day });
    updateCompassUi(); renderSettings(); showCloudSettings();
  }
  $('langBtn').addEventListener('click', () => {
    lang = lang === 'ru' ? 'zh' : 'ru';
    lsSet('lang', lang);
    applyLang(); refreshDynamicTexts();
  });

  // ---------- UI: observer modal ----------
  function showObserverModal() {
    const sel = $('observerSelect');
    const saved = lsGet('observer');
    const known = Array.from(sel.options).some((o) => o.value === saved && o.value && o.value !== '__other__');
    if (saved) {
      if (known) { sel.value = saved; $('observerOther').classList.add('hidden'); }
      else { sel.value = '__other__'; $('observerOther').value = saved; $('observerOther').classList.remove('hidden'); }
    }
    $('observerModal').classList.remove('hidden');
  }
  $('observerSelect').addEventListener('change', () => {
    const other = $('observerSelect').value === '__other__';
    $('observerOther').classList.toggle('hidden', !other);
    if (other) $('observerOther').focus();
  });
  $('observerConfirm').addEventListener('click', async () => {
    let v = $('observerSelect').value;
    if (v === '__other__') v = $('observerOther').value.trim();
    if (!v) { $('observerSelect').focus(); return; }
    observer = safeName(v);
    lsSet('observer', observer);
    $('observerModal').classList.add('hidden');
    V = T; await loadToday();
    startWatch();
    setTracking(true);
    runSync();
    prefetchTiles(true);
    offerImport();
  });
  $('changeObserver').addEventListener('click', () => { setTracking(false); showObserverModal(); });

  // ---------- UI: habitat picker (shared by the record form and the edit card) ----------
  function fillRegionSelect(sel, rid) {
    sel.innerHTML = '';
    for (const r of DB.regions) { const o = document.createElement('option'); o.value = r.id; o.textContent = L(r); sel.appendChild(o); }
    if (!rid) { const o = document.createElement('option'); o.value = ''; o.textContent = t('region_none'); o.disabled = true; o.selected = true; sel.insertBefore(o, sel.firstChild); }
    else sel.value = rid;
  }
  function habLabel(o) {
    if (!o) return t('hab_pick');
    if (o.other) return t('hab_other');
    const nm = (o.rec && (lang === 'zh' ? (o.rec.zh || o.rec.ru) : (o.rec.ru || o.rec.zh))) || L(o.cls);
    return o.type == null ? `${o.cls.id} ${nm}` : `${o.cls.id}.${o.type} ${nm}`;
  }
  let habPick = null; // { rid, value, cb }
  function openHabPicker(rid, value, cb) {
    habPick = { rid, value, cb };
    const box = $('habList'); box.innerHTML = '';
    let lastCat = null, lastCls = null;
    const opts = habitatOptions(rid), perCls = new Map();
    for (const o of opts) if (!o.other) perCls.set(o.cls.id, (perCls.get(o.cls.id) || 0) + 1);
    for (const o of opts) {
      if (!o.other) {
        const cat = catById.get(o.cls.cat);
        if (cat !== lastCat) { lastCat = cat; lastCls = null; const h = document.createElement('div'); h.className = 'hab-cat'; h.textContent = cat ? `${cat.id}. ${L(cat)}` : '—'; box.appendChild(h); }
        if (o.cls !== lastCls) { lastCls = o.cls; if (perCls.get(o.cls.id) === 1 && o.type == null && !(o.rec && (o.rec.ru || o.rec.zh))) { /* единственный пункт без своего названия — заголовок дублировал бы его */ } else { const h = document.createElement('div'); h.className = 'hab-cls'; h.textContent = `${o.cls.id} ${L(o.cls)}`; box.appendChild(h); } }
      }
      const b = document.createElement('button'); b.type = 'button'; b.className = 'hab-item' + (o.other ? ' other' : '') + (value === o.value ? ' sel' : '');
      b.textContent = habLabel(o);
      b.addEventListener('click', () => { $('habModal').classList.add('hidden'); const p = habPick; habPick = null; p.cb(o.value); });
      box.appendChild(b);
    }
    $('habModal').classList.remove('hidden');
    const s = box.querySelector('.sel'); if (s) s.scrollIntoView({ block: 'center' });
  }
  $('habClose').addEventListener('click', () => $('habModal').classList.add('hidden'));
  let habValue = lsGet('last_class') || '';
  function fillClasses() {
    fillRegionSelect($('region'), region);
    if (habValue && !habitatByValue(region, habValue)) habValue = '';
    $('regionEmpty').classList.toggle('hidden', !region || habitatOptions(region).length > 1);
    $('categoryBtn').textContent = habLabel(habitatByValue(region, habValue));
    showHabitatInfo();
  }
  $('categoryBtn').addEventListener('click', () => openHabPicker(region, habValue, (v) => { habValue = v; lsSet('last_class', v); fillClasses(); }));
  function showHabitatInfo() {
    const o = habitatByValue(region, habValue);
    const box = $('habInfo'), txt = $('habInfoText');
    if (!o || o.other) { box.classList.add('hidden'); return; }
    const cat = catById.get(o.cls.cat);
    const parts = [];
    if (cat && cat.def_ru && lang === 'ru') parts.push(`${cat.ru}: ${cat.def_ru}`);
    if (o.rec) {
      const meta = [];
      if (o.rec.area_ha != null) meta.push(`${t('area')}: ${Math.round(o.rec.area_ha).toLocaleString('ru-RU')} ${t('ha')}`);
      if (o.rec.share_pct != null) meta.push(`${o.rec.share_pct.toLocaleString('ru-RU')} %`);
      if (meta.length) parts.push(meta.join(' · '));
      if (o.rec.community) parts.push(o.rec.community);
      if (o.rec.source) parts.push(`${t('source')}: ${o.rec.source}`);
    }
    if (!parts.length) { box.classList.add('hidden'); return; }
    txt.innerHTML = parts.map((s) => `<p>${esc(s)}</p>`).join('');
    box.classList.remove('hidden');
  }

  // ---------- UI: record point ----------
  $('record').disabled = true;
  $('record').addEventListener('click', async () => {
    if (!lastFix) { setStatus(t('no_gps'), true); return; }
    updateDraftSnow();
    const snowInput = snowInputResult(draftSnowHeights, draftSnowMasses, draftSnowPlan);
    if (snowInput.error) {
      $('snowBox').open = true;
      setStatus(t(snowInput.error === 'incomplete' ? 'snow_incomplete_status' : 'snow_invalid'), true);
      return;
    }
    $('record').disabled = true;
    try {
      const c = lastFix.coords;
      const now = new Date();
      if (todayKey(now) !== T.day) await loadToday();
      const p = Object.assign({
        observer, date_local: T.day, time_local: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`, datetime_utc: now.toISOString()
      }, habFields(region, habitatByValue(region, habValue)), {
        description: $('note').value.trim(),
        latitude: c.latitude, longitude: c.longitude, altitude_m: c.altitude == null ? null : c.altitude, accuracy_m: c.accuracy == null ? null : c.accuracy,
        signs: draftSigns.slice(), snow: snowInput.metrics ? snowRecord(snowInput.metrics, $('snowDraftExternalId').value) : null, photo_next: 1
      });
      p.point_no = await nextPointNo(T.day);
      p.id = await dbAdd('points', p);
      T.points.push(p);
      bumpFavs(p.signs, region);
      if (V !== T) await viewDay(T.day); else redrawPoints();
      refreshPhotoUi(p.id);
      mirrorFiles(true);
      markDirty('data', T.day);
      vibrate(60);
      $('note').value = ''; $('snowDraftExternalId').value = ''; draftSigns = []; renderDraftSigns();
      draftSnowHeights = Array(SNOW_HEIGHT_COUNT).fill(''); draftSnowMasses = Array(SNOW_MASS_COUNT).fill(''); draftSnowPlan = '4-1'; renderDraftSnow();
      setStatus(t('saved_point', { id: p.point_no, code: habitatCode(p), t: p.time_local, acc: Math.round(p.accuracy_m || 0) }) + (p.signs.length ? ` · 🐾 ${p.signs.length}` : ''));
      statusHold = Date.now() + 6000;
    } finally { $('record').disabled = false; }
  });

  $('clearDay').addEventListener('click', async () => {
    if (!observer) return;
    const dk = V.day;
    if (!confirm(t('confirm_clear', { o: observer, d: dk }))) return;
    await dbDeleteDay('points', observer, dk); await dbDeleteDay('track', observer, dk); await dbDeleteDay('photos', observer, dk);
    for (const [n] of dayFiles(emptyDay(dk))) await opfsRemove(n);
    try { const items = await S.getAll(db, 'outbox'); for (const it of items) if (it.path.startsWith(dayDir(dk) + '/')) await S.del(db, 'outbox', it.path); } catch (_) {}
    dirtyDays.delete(dk);
    if (dk === T.day) { T = emptyDay(dk); curSeg = 1; V = T; } else V = emptyDay(dk);
    redrawPoints(); redrawTrack(); refreshPhotoUi(); showSync(); await refreshDays();
    setStatus(t('cleared'));
  });
  $('trackToggle').addEventListener('click', () => setTracking(!tracking));

  // ---------- animal signs: list block + bottom sheet ----------
  const CARD_LINKS = () => `<div class="cardlinks">📏 ${esc(t('card_lbl'))}: <a href="card/footprint-cards-A4.png" download="footprint-cards-A4.png">${esc(t('card_a4'))}</a> · <a href="card/footprint-card-5cm.png" download="footprint-card-5cm.png">${esc(t('card_one'))}</a></div>`;
  function renderSignList(box, arr, onChange) {
    box.innerHTML = (arr.length ? arr.map((s, i) => `<div class="sgrow"><span>${esc(signText(s))}${s.note ? `<small>${esc(s.note)}</small>` : ''}</span><button type="button" data-e="${i}" aria-label="edit">✎</button><button type="button" data-d="${i}" aria-label="delete">✕</button></div>`).join('') : `<p class="tiny">${esc(t('signs_none'))}</p>`)
      + `<button type="button" class="btn addsign">＋ ${esc(t('sign_add'))}</button>` + CARD_LINKS();
    box.querySelectorAll('[data-e]').forEach((b) => b.addEventListener('click', () => openSignSheet(arr, Number(b.dataset.e), onChange)));
    box.querySelectorAll('[data-d]').forEach((b) => b.addEventListener('click', () => { if (!confirm(t('sign_del_q', { s: signText(arr[Number(b.dataset.d)]) }))) return; arr.splice(Number(b.dataset.d), 1); onChange(); }));
    box.querySelector('.addsign').addEventListener('click', () => openSignSheet(arr, null, onChange));
  }
  function renderDraftSigns() {
    $('signsN').textContent = draftSigns.length;
    renderSignList($('signsList'), draftSigns, renderDraftSigns);
  }
  function snowPlan(snow) {
    return SNOW_PLANS.find((plan) => plan.id === snow?.plan)
      || SNOW_PLANS.find((plan) => snow && snow.heights_cm?.length === plan.heights && snow.masses_g?.length === plan.masses)
      || SNOW_PLANS[0];
  }
  function snowFieldsHtml(heights, masses, planId) {
    const plan = SNOW_PLANS.find((item) => item.id === planId) || SNOW_PLANS[0];
    const makeInputs = (kind, values, count) => Array.from({ length: count }, (_, i) =>
      `<input type="text" inputmode="decimal" autocomplete="off" placeholder="0,0" aria-label="${esc(t(kind === 'height' ? 'snow_height_aria' : 'snow_mass_aria', { n: i + 1 }))}" data-snow-${kind}="${i}" value="${esc(values[i] == null ? '' : values[i])}">`).join('');
    return `<div class="snow-label">${esc(t('snow_height'))} (${esc(t('snow_cm'))})</div><div class="snow-grid">${makeInputs('height', heights, plan.heights)}</div>`
      + `<div class="snow-label">${esc(t('snow_mass'))} (${esc(t('snow_g'))})</div><div class="snow-grid">${makeInputs('mass', masses, plan.masses)}</div>`;
  }
  function snowFieldValues(container) {
    return {
      heights: Array.from(container.querySelectorAll('[data-snow-height]'), (input) => input.value),
      masses: Array.from(container.querySelectorAll('[data-snow-mass]'), (input) => input.value)
    };
  }
  function updateSnowSummary(fieldsId, summaryId, countId) {
    const fields = $(fieldsId), values = snowFieldValues(fields);
    const plan = SNOW_PLANS.find((item) => item.id === $(fieldsId === 'snowDraftFields' ? 'snowDraftPlan' : 'edSnowPlan').value) || SNOW_PLANS[0];
    const hCount = values.heights.filter((v) => v.trim()).length, mCount = values.masses.filter((v) => v.trim()).length;
    $(countId).textContent = `${hCount}/${plan.heights} · ${mCount}/${plan.masses}`;
    const summary = $(summaryId), result = snowInputResult(values.heights, values.masses, plan.id);
    summary.classList.toggle('error', !!result.error);
    if (!result.hasInput) { summary.textContent = t('snow_hint'); return result; }
    if (result.error === 'incomplete') { summary.textContent = t('snow_incomplete', { h: hCount, hn: plan.heights, m: mCount, mn: plan.masses }); return result; }
    if (result.error) { summary.textContent = t('snow_invalid'); return result; }
    const s = result.metrics;
    summary.textContent = t('snow_result', {
      hmean: fmtSnow(s.heightMean, 2), hsd: fmtSnow(s.heightSd, 2),
      mmean: fmtSnow(s.massMean, 2), msd: fmtSnow(s.massSd, 2),
      density: fmtSnow(s.densityMean, 4), density_sd: fmtSnow(s.densitySd, 4),
      swe: fmtSnow(s.sweMean, 2), swe_sd: fmtSnow(s.sweSd, 2)
    });
    return result;
  }
  function renderDraftSnow() {
    $('snowDraftPlan').value = draftSnowPlan;
    $('snowDraftFields').innerHTML = snowFieldsHtml(draftSnowHeights, draftSnowMasses, draftSnowPlan);
    updateSnowSummary('snowDraftFields', 'snowDraftSummary', 'snowDraftCount');
  }
  function updateDraftSnow() {
    const values = snowFieldValues($('snowDraftFields'));
    values.heights.forEach((v, i) => { draftSnowHeights[i] = v; });
    values.masses.forEach((v, i) => { draftSnowMasses[i] = v; });
    updateSnowSummary('snowDraftFields', 'snowDraftSummary', 'snowDraftCount');
  }
  $('snowDraftFields').addEventListener('input', updateDraftSnow);
  $('snowDraftPlan').addEventListener('change', () => { updateDraftSnow(); draftSnowPlan = $('snowDraftPlan').value; renderDraftSnow(); });
  // adaptive "frequent" list: weights with exponential decay (half-life 3 days), per observer + region
  const favKey = (rid) => `fav|${observer}|${rid || '-'}`;
  async function bumpFavs(signs, rid) {
    if (!signs || !signs.length) return;
    const now = Date.now(), f = (await getMeta(favKey(rid))) || {};
    for (const s of signs) {
      const o = f[s.animal_id] || { w: 0, t: now };
      f[s.animal_id] = { w: o.w * Math.pow(0.5, (now - o.t) / (FAV_HALF_LIFE_D * 864e5)) + 1, t: now };
    }
    await putMeta(favKey(rid), f);
  }
  async function favList(rid) {
    const now = Date.now(), f = (await getMeta(favKey(rid))) || {};
    const scored = Object.keys(f).filter((id) => animalById.has(id)).map((id) => [id, f[id].w * Math.pow(0.5, (now - f[id].t) / (FAV_HALF_LIFE_D * 864e5))]).sort((a, b) => b[1] - a[1]).map((x) => animalById.get(x[0]).id);
    const out = scored.slice(0, 12);
    for (const a of DB.animals.slice().sort((x, y) => (x.order || 0) - (y.order || 0))) { if (out.length >= 12) break; if (!out.includes(a.id)) out.push(a.id); }
    return out;
  }
  const sg = { arr: null, idx: null, onChange: null, rid: '', animal: '', act: '', cmin: 1, cmax: 1, age: '', note: '', tab: 'fav', q: '', favs: [] };
  async function openSignSheet(arr, idx, onChange, rid) {
    Object.assign(sg, { arr, idx, onChange, rid: rid != null ? rid : region, q: '', tab: 'fav' });
    const s = idx != null ? arr[idx] : null;
    Object.assign(sg, s ? { animal: s.animal_id, act: s.activity_id, cmin: s.count_min, cmax: s.count_max, age: s.age_id, note: s.note || '' } : { animal: '', act: '', cmin: 1, cmax: 1, age: '', note: '' });
    sg.favs = await favList(sg.rid);
    $('sgSearch').value = ''; $('sgNote').value = sg.note;
    $('sgTitle').textContent = idx != null ? t('sign_edit') : t('sign_new');
    $('sgAdd').textContent = idx != null ? t('save') : t('sign_add_btn');
    $('sgMore').classList.toggle('hidden', idx != null);
    renderSheet();
    $('signSheet').classList.remove('hidden');
  }
  function animalBtn(a) {
    return `<button type="button" class="abtn${sg.animal === a.id ? ' sel' : ''}" data-a="${esc(a.id)}">${esc(L(a))}<small>${esc(a.lat || '')}</small></button>`;
  }
  function renderSheet() {
    const groups = [];
    DB.animals.forEach((a) => { const g = lang === 'zh' ? (a.g_zh || a.g_ru) : a.g_ru; if (!groups.includes(g)) groups.push(g); });
    $('sgTabs').innerHTML = [`<button type="button" class="chip${sg.tab === 'fav' && !sg.q ? ' sel' : ''}" data-t="fav">★ ${esc(t('sign_fav'))}</button>`]
      .concat(groups.map((g) => `<button type="button" class="chip${sg.tab === g && !sg.q ? ' sel' : ''}" data-t="${esc(g)}">${esc(g)}</button>`)).join('');
    let list;
    const q = sg.q.trim().toLowerCase();
    if (q) {
      list = DB.animals.filter((a) => [a.ru, a.zh, a.lat, a.en].some((nm) => nm && (String(nm).toLowerCase().split(/[\s,()-]+/).some((w) => w.startsWith(q)) || (/[\u4e00-\u9fff]/.test(q) && String(nm).includes(q))))).slice(0, 30);
    } else if (sg.tab === 'fav') list = sg.favs.map((id) => animalById.get(id)).filter(Boolean);
    else list = DB.animals.filter((a) => (lang === 'zh' ? (a.g_zh || a.g_ru) : a.g_ru) === sg.tab);
    if (sg.animal && !list.some((a) => a.id === sg.animal) && animalById.has(sg.animal)) list = [animalById.get(sg.animal)].concat(list);
    $('sgAnimals').innerHTML = list.length ? list.map(animalBtn).join('') : `<p class="tiny">${esc(t('sign_nothing'))}</p>`;
    $('sgActs').innerHTML = DB.sign_activities.slice().sort((a, b) => (a.order || 0) - (b.order || 0)).map((a) => `<button type="button" class="chip${sg.act === a.id ? ' sel' : ''}" data-act="${esc(a.id)}">${esc(L(a))}</button>`).join('');
    const isRange = sg.cmin != null && sg.cmax != null && sg.cmin !== sg.cmax;
    $('sgCount').value = sg.cmin == null ? '' : (isRange ? `${sg.cmin}–${sg.cmax}` : String(sg.cmin));
    $('sgRanges').innerHTML = DB.sign_count_ranges.slice().sort((a, b) => (a.order || 0) - (b.order || 0)).map((r) => `<button type="button" class="chip${isRange && sg.cmin === r.min && sg.cmax === r.max ? ' sel' : ''}" data-r="${r.min}-${r.max}">${esc(r.label)}</button>`).join('');
    $('sgAge').innerHTML = DB.sign_age.map((a) => `<button type="button" class="${sg.age === a.id ? 'sel' : ''}" data-age="${esc(a.id)}">${esc(lang === 'zh' ? (a.s_zh || a.zh) : (a.s_ru || a.ru))}</button>`).join('');
    const ready = !!(sg.animal && sg.act && sg.age);
    $('sgAdd').disabled = !ready; $('sgMore').disabled = !ready;
    $('sgSel').textContent = sg.animal ? L(animalById.get(sg.animal)) : t('sign_pick');
  }
  $('sgTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-t]'); if (!b) return; sg.tab = b.dataset.t; sg.q = ''; $('sgSearch').value = ''; renderSheet(); });
  $('sgSearch').addEventListener('input', () => { sg.q = $('sgSearch').value; renderSheet(); });
  $('sgAnimals').addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (!b) return; sg.animal = animalById.get(b.dataset.a).id; renderSheet(); });
  $('sgActs').addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (!b) return; sg.act = actById.get(b.dataset.act).id; renderSheet(); });
  $('sgAge').addEventListener('click', (e) => { const b = e.target.closest('[data-age]'); if (!b) return; sg.age = ageById.get(b.dataset.age).id; renderSheet(); });
  $('sgRanges').addEventListener('click', (e) => { const b = e.target.closest('[data-r]'); if (!b) return; const [a, c] = b.dataset.r.split('-').map(Number); sg.cmin = a; sg.cmax = c; renderSheet(); });
  const stepCount = (d) => { const base = sg.cmin == null ? 0 : (sg.cmin !== sg.cmax ? sg.cmin : sg.cmin); const n = Math.max(1, base + d); sg.cmin = n; sg.cmax = n; renderSheet(); };
  $('sgMinus').addEventListener('click', () => stepCount(-1));
  $('sgPlus').addEventListener('click', () => stepCount(+1));
  $('sgCount').addEventListener('change', () => {
    const m = $('sgCount').value.trim().match(/^(\d+)\s*(?:[-–—]\s*(\d+))?$/);
    if (!m) { sg.cmin = null; sg.cmax = null; } else { const a = Number(m[1]), b = m[2] ? Number(m[2]) : a; sg.cmin = Math.min(a, b); sg.cmax = Math.max(a, b); }
    renderSheet();
  });
  function sheetRecord() { return { animal_id: sg.animal, activity_id: sg.act, count_min: sg.cmin, count_max: sg.cmax, age_id: sg.age, note: $('sgNote').value.trim() }; }
  $('sgAdd').addEventListener('click', () => {
    const rec = sheetRecord();
    if (sg.idx != null) sg.arr[sg.idx] = Object.assign(sg.arr[sg.idx], rec); else { rec._new = true; sg.arr.push(rec); }
    $('signSheet').classList.add('hidden'); sg.onChange && sg.onChange();
  });
  $('sgMore').addEventListener('click', () => {
    const rec = sheetRecord(); rec._new = true; sg.arr.push(rec); sg.onChange && sg.onChange();
    Object.assign(sg, { act: '', cmin: 1, cmax: 1, age: '', note: '' }); $('sgNote').value = '';
    renderSheet(); toast(t('sign_added', { s: signText(rec) }));
  });
  $('sgClose').addEventListener('click', () => $('signSheet').classList.add('hidden'));
  $('signsList') && renderDraftSigns();
  const cleanSigns = (arr) => arr.map((s) => ({ animal_id: s.animal_id, activity_id: s.activity_id, count_min: s.count_min, count_max: s.count_max, age_id: s.age_id, note: s.note || '' }));

  // ---------- edit card (any point of any day of the observer) ----------
  let ed = null; // { dd, p, d:{region,hab,desc,lat,lon,moved}, signs, del:Set }
  function openEdit(id) {
    const dd = V.points.some((p) => p.id === id) ? V : T;
    const p = dd.points.find((x) => x.id === id);
    if (!p) return;
    ed = {
      dd, p, d: { region: p.region_id || '', hab: habValueOf(p), desc: p.description || '', lat: p.latitude, lon: p.longitude, moved: false },
      signs: (p.signs || []).map((s) => Object.assign({}, s)),
      snowPlan: snowPlan(p.snow).id,
      snowHeights: Array.from({ length: SNOW_HEIGHT_COUNT }, (_, i) => p.snow && p.snow.heights_cm[i] != null ? String(p.snow.heights_cm[i]) : ''),
      snowMasses: Array.from({ length: SNOW_MASS_COUNT }, (_, i) => p.snow && p.snow.masses_g[i] != null ? String(p.snow.masses_g[i]) : ''),
      snowExternalId: snowExternalId(p.snow),
      del: new Set(), dirty: false
    };
    $('editOv').classList.remove('hidden');
    renderEdit();
  }
  function edDirty() { ed.dirty = true; $('edSave').disabled = false; }
  const urlCache = new Map();
  function photoUrl(ph) { if (!urlCache.has(ph.id)) urlCache.set(ph.id, URL.createObjectURL(ph.blob)); return urlCache.get(ph.id); }
  function renderEdit() {
    const { p, d, dd } = ed;
    $('edTitle').textContent = `${t('pt_no')}${p.point_no} · ${p.date_local} ${p.time_local.slice(0, 5)}`;
    $('edBadge').textContent = p.imported ? 'Habitat 32' : '';
    fillRegionSelect($('edRegion'), d.region);
    if (d.hab && d.region && !habitatByValue(d.region, d.hab) && d.region === p.region_id) $('edHab').textContent = `${habitatCode(p)} ${className(p)}`;
    else $('edHab').textContent = habLabel(habitatByValue(d.region, d.hab));
    $('edDesc').value = d.desc;
    $('edCoords').textContent = `${d.lat.toFixed(6)}, ${d.lon.toFixed(6)}`;
    const ol0 = p.coords_edited ? [p.orig_latitude, p.orig_longitude] : [p.latitude, p.longitude];
    const dist = haversine(ol0[0], ol0[1], d.lat, d.lon);
    $('edMoved').textContent = (p.coords_edited || d.moved) && dist >= 0.5 ? t('moved_by', { m: Math.round(dist), r: rumbLabel(rumbOf(bearing(ol0[0], ol0[1], d.lat, d.lon))) }) : (p.accuracy_m != null ? `GPS ±${Math.round(p.accuracy_m)} m` : '');
    const phs = dd.photos.filter((x) => x.point_id === p.id);
    const left = phs.filter((x) => !ed.del.has(x.id)).length;
    $('edPhN').textContent = ed.del.size ? `${left} / ${phs.length}` : String(phs.length);
    $('edPhotos').innerHTML = phs.length ? phs.map((ph) => `<div class="thumb${ed.del.has(ph.id) ? ' del' : ''}" data-ph="${ph.id}"><img loading="lazy" src="${photoUrl(ph)}" alt=""><span>${ph.seq}${ph.view === 'down' ? ' 🐾' : ''}${ph.track_length_cm ? ' 📏' : ''}</span><button type="button" data-x="${ph.id}">${ed.del.has(ph.id) ? '↶' : '✕'}</button></div>`).join('') : `<p class="tiny">${esc(t('no_photos_pt'))}</p>`;
    $('edPhDelLast').disabled = !left; $('edPhDelAll').disabled = !left;
    $('edPhAdd').disabled = false;
    $('edSignsN').textContent = ed.signs.length;
    renderSignList($('edSigns'), ed.signs, () => { edDirty(); renderEdit(); });
    $('edSnowPlan').value = ed.snowPlan;
    $('edSnowExternalId').value = ed.snowExternalId;
    $('edSnowFields').innerHTML = snowFieldsHtml(ed.snowHeights, ed.snowMasses, ed.snowPlan);
    updateSnowSummary('edSnowFields', 'edSnowSummary', 'edSnowCount');
    $('edSave').disabled = !ed.dirty;
  }
  $('edRegion').addEventListener('change', () => { ed.d.region = $('edRegion').value; if (!habitatByValue(ed.d.region, ed.d.hab)) ed.d.hab = ''; edDirty(); renderEdit(); });
  $('edHab').addEventListener('click', () => openHabPicker(ed.d.region, ed.d.hab, (v) => { ed.d.hab = v; ed.habChanged = true; edDirty(); renderEdit(); }));
  $('edDesc').addEventListener('input', () => { ed.d.desc = $('edDesc').value; edDirty(); });
  $('edSnowExternalId').addEventListener('input', () => { ed.snowExternalId = $('edSnowExternalId').value; edDirty(); });
  $('edSnowFields').addEventListener('input', () => {
    const values = snowFieldValues($('edSnowFields'));
    values.heights.forEach((v, i) => { ed.snowHeights[i] = v; });
    values.masses.forEach((v, i) => { ed.snowMasses[i] = v; });
    updateSnowSummary('edSnowFields', 'edSnowSummary', 'edSnowCount');
    edDirty();
  });
  $('edSnowPlan').addEventListener('change', () => {
    const values = snowFieldValues($('edSnowFields'));
    values.heights.forEach((v, i) => { ed.snowHeights[i] = v; });
    values.masses.forEach((v, i) => { ed.snowMasses[i] = v; });
    ed.snowPlan = $('edSnowPlan').value;
    renderEdit(); edDirty();
  });
  $('edPhotos').addEventListener('click', (e) => {
    const x = e.target.closest('[data-x]');
    if (x) { const id = Number(x.dataset.x); if (ed.del.has(id)) ed.del.delete(id); else ed.del.add(id); edDirty(); renderEdit(); return; }
    const th = e.target.closest('[data-ph]'); if (th) showPhoto(Number(th.dataset.ph));
  });
  $('edPhDelLast').addEventListener('click', () => {
    const phs = ed.dd.photos.filter((x) => x.point_id === ed.p.id && !ed.del.has(x.id));
    if (phs.length) { ed.del.add(phs[phs.length - 1].id); edDirty(); renderEdit(); }
  });
  $('edPhDelAll').addEventListener('click', () => {
    ed.dd.photos.filter((x) => x.point_id === ed.p.id).forEach((x) => ed.del.add(x.id)); edDirty(); renderEdit();
  });
  $('edPhAdd').addEventListener('click', () => openCamera(ed.p, ed.dd));
  function closeEdit() { $('editOv').classList.add('hidden'); ed = null; }
  $('edCancel').addEventListener('click', () => { if (ed && ed.dirty && !confirm(t('discard_q'))) return; closeEdit(); });
  $('edBack').addEventListener('click', () => $('edCancel').click());
  $('edSave').addEventListener('click', async () => {
    const { p, d, dd } = ed;
    const snowInput = snowInputResult(ed.snowHeights, ed.snowMasses, ed.snowPlan);
    if (snowInput.error) {
      $('edSnowBox').open = true;
      setStatus(t(snowInput.error === 'incomplete' ? 'snow_incomplete_status' : 'snow_invalid'), true);
      return;
    }
    if (d.region !== (p.region_id || '') || ed.habChanged) Object.assign(p, habFields(d.region, habitatByValue(d.region, d.hab)));
    p.description = d.desc.trim();
    p.snow = snowInput.metrics ? snowRecord(snowInput.metrics, $('edSnowExternalId').value) : null;
    if (d.moved) {
      if (!p.coords_edited) { p.orig_latitude = p.latitude; p.orig_longitude = p.longitude; }
      p.latitude = d.lat; p.longitude = d.lon;
      p.coords_edited = haversine(p.orig_latitude, p.orig_longitude, d.lat, d.lon) >= 0.5;
    }
    const newSigns = ed.signs.filter((s) => s._new);
    p.signs = cleanSigns(ed.signs);
    p.edited_utc = new Date().toISOString();
    await dbPut('points', p);
    for (const id of ed.del) { const ph = dd.photos.find((x) => x.id === id); if (ph) await deletePhoto(dd, ph); }
    bumpFavs(newSigns, p.region_id);
    afterDayChange(dd);
    setStatus(t('pt_saved', { n: p.point_no })); statusHold = Date.now() + 5000;
    closeEdit();
  });
  $('edDelete').addEventListener('click', async () => {
    const { p, dd } = ed;
    const phs = dd.photos.filter((x) => x.point_id === p.id);
    if (!confirm(t('pt_del_q', { n: p.point_no, k: phs.length, s: (p.signs || []).length }))) return;
    for (const ph of phs) await deletePhoto(dd, ph);
    await dbDel('points', p.id);
    dd.points.splice(dd.points.indexOf(p), 1);
    afterDayChange(dd);
    setStatus(t('pt_deleted', { n: p.point_no })); statusHold = Date.now() + 5000;
    closeEdit();
  });
  async function deletePhoto(dd, ph) {
    await dbDel('photos', ph.id);
    const i = dd.photos.indexOf(ph); if (i >= 0) dd.photos.splice(i, 1);
    if (urlCache.has(ph.id)) { URL.revokeObjectURL(urlCache.get(ph.id)); urlCache.delete(ph.id); }
    try { await outboxDelete(`${dayDir(dd.day)}/photos/${ph.filename}`); } catch (_) {}
  }
  function afterDayChange(dd) {
    if (dd === V) redrawPoints();
    if (dd === T) { refreshPhotoUi(); mirrorFiles(true); }
    markDirty('data', dd.day);
  }
  // full-size photo
  let phShown = null;
  function showPhoto(id) {
    const ph = ed && ed.dd.photos.find((x) => x.id === id); if (!ph) return;
    phShown = ph;
    $('phImg').src = photoUrl(ph);
    $('phCap').textContent = `${ph.filename}${ph.view ? ' · ' + viewLabel(ph.view) : ''}${ph.track_length_cm ? ` · ${fmt1(ph.track_length_cm)} × ${fmt1(ph.track_width_cm)} ${t('cm')}` : ''}`;
    $('phDel').textContent = ed.del.has(id) ? t('ph_restore') : t('ph_delete');
    $('phView').classList.remove('hidden');
  }
  $('phClose').addEventListener('click', () => $('phView').classList.add('hidden'));
  $('phDel').addEventListener('click', () => { if (!ed || !phShown) return; if (ed.del.has(phShown.id)) ed.del.delete(phShown.id); else ed.del.add(phShown.id); edDirty(); renderEdit(); $('phView').classList.add('hidden'); });

  // ---------- move a point on the map (crosshair) ----------
  let moveMap = null;
  const origSource = new ol.source.Vector();
  function baseLayersCopy() {
    return [osmLayer, satLayer, tdtVecLayer, tdtCvaLayer, tdtImgLayer, tdtCiaLayer].filter((l) => l.getVisible()).map((l) => new ol.layer.Tile({ source: l.getSource() }));
  }
  function moveInfo() {
    const c = ol.proj.toLonLat(moveMap.getView().getCenter());
    const p = ed.p, o = p.coords_edited ? [p.orig_latitude, p.orig_longitude] : [p.latitude, p.longitude];
    const dist = haversine(o[0], o[1], c[1], c[0]);
    $('moveInfo').innerHTML = `<b>${c[1].toFixed(6)}, ${c[0].toFixed(6)}</b><br>${dist < 0.5 ? esc(t('move_orig')) : esc(t('moved_by', { m: Math.round(dist), r: rumbLabel(rumbOf(bearing(o[0], o[1], c[1], c[0]))) }))}`;
  }
  $('edMove').addEventListener('click', () => {
    $('moveOv').classList.remove('hidden');
    const center = ol.proj.fromLonLat([ed.d.lon, ed.d.lat]);
    const p = ed.p, o = p.coords_edited ? [p.orig_longitude, p.orig_latitude] : [p.longitude, p.latitude];
    origSource.clear();
    const of = new ol.Feature(new ol.geom.Point(ol.proj.fromLonLat(o))); origSource.addFeature(of);
    const layers = baseLayersCopy().concat([new ol.layer.Vector({ source: trackSource, style: trackStyle }), new ol.layer.Vector({ source: posSource, style: posStyle }),
      new ol.layer.Vector({ source: origSource, style: new ol.style.Style({ image: new ol.style.Circle({ radius: 7, fill: new ol.style.Fill({ color: 'rgba(255,255,255,.5)' }), stroke: new ol.style.Stroke({ color: '#9e9e9e', width: 2 }) }) }) })]);
    if (!moveMap) {
      moveMap = new ol.Map({ target: 'moveMap', layers, view: new ol.View({ center, zoom: Math.max(17, map.getView().getZoom() || 17), maxZoom: 20 }),
        controls: ol.control.defaults.defaults({ rotate: false, zoom: false, attribution: false }).extend([new ol.control.ScaleLine({ units: 'metric', minWidth: 70 })]) });
      moveMap.getView().on('change:center', moveInfo);
    } else {
      moveMap.setLayers(layers);
      moveMap.getView().setCenter(center); moveMap.getView().setZoom(Math.max(17, map.getView().getZoom() || 17));
      moveMap.updateSize();
    }
    moveInfo();
  });
  $('moveCancel').addEventListener('click', () => $('moveOv').classList.add('hidden'));
  $('moveReset').addEventListener('click', () => {
    const p = ed.p, o = p.coords_edited ? [p.orig_longitude, p.orig_latitude] : [p.longitude, p.latitude];
    moveMap.getView().animate({ center: ol.proj.fromLonLat(o), duration: 250 });
  });
  $('moveOk').addEventListener('click', () => {
    const c = ol.proj.toLonLat(moveMap.getView().getCenter());
    ed.d.lat = c[1]; ed.d.lon = c[0]; ed.d.moved = true;
    $('moveOv').classList.add('hidden'); edDirty(); renderEdit();
  });

  // ---------- import from Habitat 32 (read-only copy of its local database) ----------
  function openOldDb() {
    return new Promise((res) => {
      let created = false;
      const r = indexedDB.open(OLD_DB_NAME);
      r.onupgradeneeded = () => { created = true; try { r.transaction.abort(); } catch (_) {} };
      r.onsuccess = () => { if (created) { r.result.close(); res(null); } else res(r.result); };
      r.onerror = () => res(null);
      r.onblocked = () => res(null);
    });
  }
  const oldAll = (odb, store) => new Promise((res) => { try { const q = odb.transaction(store, 'readonly').objectStore(store).getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => res([]); } catch (_) { res([]); } });
  async function offerImport() {
    if (await getMeta('h32_import')) return;
    if (indexedDB.databases) { try { const l = await indexedDB.databases(); if (!l.some((x) => x.name === OLD_DB_NAME)) return; } catch (_) {} }
    const odb = await openOldDb(); if (!odb) return;
    const n = odb.objectStoreNames.contains('points') ? (await oldAll(odb, 'points')).length : 0; odb.close();
    if (!n) return;
    $('importHintText').textContent = t('import_offer', { n });
    $('importHint').classList.remove('hidden');
  }
  async function importOld() {
    $('importHint').classList.add('hidden');
    const odb = await openOldDb();
    if (!odb || !odb.objectStoreNames.contains('points')) { toast(t('import_none')); return; }
    const pts = await oldAll(odb, 'points'), phs = odb.objectStoreNames.contains('photos') ? await oldAll(odb, 'photos') : [], trk = odb.objectStoreNames.contains('track') ? await oldAll(odb, 'track') : [];
    odb.close();
    const groups = new Map();
    for (const p of pts.sort((a, b) => a.id - b.id)) { const k = `${p.observer}|${p.date_local}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
    let np = 0, nph = 0;
    for (const [k, arr] of groups) {
      const [obs, dk] = k.split('|');
      const exist = await dbGetDay('points', obs, dk);
      let no = exist.reduce((m, p) => Math.max(m, p.point_no || 0), Math.max(0, (await getMeta(`pno|${obs}|${dk}`)) || 0));
      for (const op of arr) {
        const myPh = phs.filter((x) => x.point_id === op.id);
        const p = Object.assign({}, op); delete p.id;
        p.point_no = ++no; p.signs = []; p.imported = 'h32'; p.old_id = op.id;
        p.photo_next = myPh.reduce((m, x) => Math.max(m, x.seq || 0), 0) + 1;
        const nid = await dbAdd('points', p); np++;
        for (const ph of myPh) { const q = Object.assign({}, ph); delete q.id; q.point_id = nid; q.point_no = p.point_no; q.imported = 'h32'; await dbAdd('photos', q); nph++; }
      }
      await putMeta(`pno|${obs}|${dk}`, no);
    }
    await new Promise((res) => {
      const tx = db.transaction('track', 'readwrite'), st = tx.objectStore('track');
      for (const v of trk) { const q = Object.assign({}, v); delete q.id; q.seg = q.seg || 1; q.imported = 'h32'; st.add(q); }
      tx.oncomplete = res; tx.onerror = res;
    });
    await putMeta('h32_import', Date.now());
    toast(t('import_done', { p: np, f: nph, t: trk.length }));
    await loadToday();
    renderSettings();
  }
  $('importYes').addEventListener('click', importOld);
  $('importNo').addEventListener('click', async () => { $('importHint').classList.add('hidden'); await putMeta('h32_import', -1); renderSettings(); });
  $('importBtn').addEventListener('click', async () => {
    if ((await getMeta('h32_import')) > 0 && !confirm(t('import_again'))) return;
    importOld();
  });

  // ---------- settings ----------
  const setting = (k, def) => { const v = lsGet(k); return v == null ? def : v; };
  function renderSettings() {
    $('setCam').value = setting('cam', 'app');
    $('setReview').checked = setting('review', '1') === '1';
    $('setHires').checked = setting('hires', '1') === '1';
    $('setHires').disabled = !('ImageCapture' in window);
    $('setHiresNote').textContent = 'ImageCapture' in window ? '' : t('set_hires_na');
    getMeta('h32_import').then((v) => { $('importState').textContent = v > 0 ? t('import_was', { d: new Date(v).toLocaleDateString() }) : ''; });
  }
  $('setCam').addEventListener('change', () => lsSet('cam', $('setCam').value));
  $('setReview').addEventListener('change', () => lsSet('review', $('setReview').checked ? '1' : '0'));
  $('setHires').addEventListener('change', () => lsSet('hires', $('setHires').checked ? '1' : '0'));

  // ---------- camera: compass, level, contrast; full sensor resolution via ImageCapture when available ----------
  const cam = { point: null, dd: null, stream: null, ic: null, contrast: setting('contrast', 'auto'), measureNext: false };
  function selectedPoint() { return T.points.find((p) => String(p.id) === $('photoPoint').value) || null; }
  function contrastOn(view) { return cam.contrast === 'on' || (cam.contrast === 'auto' && view === 'down'); }
  function updateCamButtons() {
    $('camContrast').textContent = `${t('contrast')}: ${t('ct_' + cam.contrast)}`;
    $('camContrast').classList.toggle('on', cam.contrast !== 'off');
    $('camMeasure').classList.toggle('on', cam.measureNext);
    const tl = freshTilt();
    $('camVideo').classList.toggle('contrast', contrastOn(tl ? viewOf(tl.pitch) : ''));
  }
  async function openCamera(p, dd) {
    p = p || selectedPoint(); dd = dd || T;
    if (!p) { setStatus(t('record_first_status'), true); return; }
    cam.point = p; cam.dd = dd; cam.measureNext = false;
    startCompass();
    loadScript('vendor/piexif.js').catch(() => {});
    if (setting('cam', 'app') === 'sys') { $('photoFile').click(); return; }
    $('camModal').classList.remove('hidden');
    $('camMeta').textContent = `${pointLabel(p)}${dd !== T ? ' · ' + dd.day : ''}`;
    updateCamButtons(); updateCompassUi();
    const hiRes = 'ImageCapture' in window && setting('hires', '1') === '1';
    try {
      cam.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: hiRes ? 1920 : 3840 }, height: { ideal: hiRes ? 1080 : 2160 } }, audio: false });
      $('camVideo').srcObject = cam.stream;
      cam.ic = null;
      if (hiRes) { try { cam.ic = new ImageCapture(cam.stream.getVideoTracks()[0]); } catch (_) { cam.ic = null; } }
    } catch (e) { closeCamera(); $('photoFile').click(); }
  }
  function closeCamera() {
    $('camModal').classList.add('hidden');
    if (cam.stream) { cam.stream.getTracks().forEach((x) => x.stop()); cam.stream = null; }
    cam.ic = null;
    $('camVideo').srcObject = null;
  }
  function captureMeta(fromSystem) {
    const now = new Date();
    const h = (heading != null && Date.now() - headingAt < 15000) ? heading : null;
    const r = h != null ? rumbOf(h) : null;
    const c = lastFix ? lastFix.coords : null;
    const tl = fromSystem ? null : freshTilt();
    return {
      at: now, datetime_utc: now.toISOString(), datetime_local: localDateTime(now),
      latitude: c ? c.latitude : (cam.point.latitude ?? null), longitude: c ? c.longitude : (cam.point.longitude ?? null),
      altitude_m: c && c.altitude != null ? c.altitude : null, accuracy_m: c && c.accuracy != null ? c.accuracy : null,
      heading_deg: h, rumb_en: r ? r.en : '', rumb_ru: r ? r.ru : '', rumb_zh: r ? r.zh : '',
      pitch_deg: tl ? tl.pitch : null, roll_deg: tl ? tl.roll : null, nadir_deg: tl ? tl.nadir : null, view: tl ? viewOf(tl.pitch) : ''
    };
  }
  const timeout = (pr, ms) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  async function decodeBlob(blob) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
    catch (_) { return await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = URL.createObjectURL(blob); }); }
  }
  const dimsOf = (img) => [img.videoWidth || img.naturalWidth || img.width, img.videoHeight || img.naturalHeight || img.height];
  // work canvas (<= MAX_SIDE), optional 90° rotation when the sensor photo is sideways relative to the preview
  function toWork(img, rotate) {
    let [w, h] = dimsOf(img);
    const s = Math.min(1, MAX_SIDE / Math.max(w, h));
    const dw = Math.round(w * s), dh = Math.round(h * s);
    const cv = document.createElement('canvas');
    if (rotate) { cv.width = dh; cv.height = dw; } else { cv.width = dw; cv.height = dh; }
    const ctx = cv.getContext('2d');
    if (rotate) { ctx.translate(dh, 0); ctx.rotate(Math.PI / 2); }
    ctx.drawImage(img, 0, 0, dw, dh);
    return cv;
  }
  let shooting = false;
  $('camShutter').addEventListener('click', async () => {
    const v = $('camVideo');
    if (!v.videoWidth || shooting) return;
    shooting = true; $('camShutter').disabled = true;
    const meta = captureMeta(false);
    vibrate(30); $('camFlash').classList.remove('hidden'); setTimeout(() => $('camFlash').classList.add('hidden'), 120);
    let work = null;
    try {
      const frame = toWork(v, false); // instant fallback, taken at the moment of the press
      if (cam.ic) {
        try {
          const blob = await timeout(cam.ic.takePhoto(), 5000);
          const bmp = await decodeBlob(blob);
          const [bw, bh] = dimsOf(bmp);
          if (bw * bh > v.videoWidth * v.videoHeight) work = toWork(bmp, (bw > bh) !== (v.videoWidth > v.videoHeight));
          if (bmp.close) bmp.close();
        } catch (_) { work = null; }
      }
      work = work || frame;
      const measure = cam.measureNext; cam.measureNext = false; updateCamButtons();
      if (setting('review', '1') === '1' || measure) openReview(work, meta, measure);
      else queueSave(work, meta, { contrast: contrastOn(meta.view), m: null });
    } catch (e) { setStatus(t('photo_failed', { e: (e && e.message) || e }), true); }
    finally { shooting = false; $('camShutter').disabled = false; }
  });
  $('camClose').addEventListener('click', closeCamera);
  $('camContrast').addEventListener('click', () => { cam.contrast = { auto: 'on', on: 'off', off: 'auto' }[cam.contrast]; lsSet('contrast', cam.contrast); updateCamButtons(); });
  $('camMeasure').addEventListener('click', () => { cam.measureNext = !cam.measureNext; updateCamButtons(); if (cam.measureNext) toast(t('measure_next')); });
  $('photoFile').addEventListener('change', async () => {
    const f = $('photoFile').files[0];
    $('photoFile').value = '';
    if (!f || !cam.point) return;
    try {
      const meta = captureMeta(true);
      const bmp = await decodeBlob(f);
      const work = toWork(bmp, false);
      if (setting('review', '1') === '1') openReview(work, meta, false); else queueSave(work, meta, { contrast: false, m: null });
    } catch (e) { setStatus(t('photo_failed', { e: (e && e.message) || (e && e.type) || e }), true); }
  });
  window.addEventListener('resize', () => { if (!$('camModal').classList.contains('hidden')) { drawCamOverlay(); drawLevel(); } if (rv) layoutReview(); });
  // keep the live contrast preview in step with the view
  setInterval(() => { if (!$('camModal').classList.contains('hidden')) updateCamButtons(); }, 700);

  // ---------- review after the shot: keep / retake, contrast, view, track size ----------
  const HM = window.HFMeasure;
  let rv = null; // { work, meta, contrast, view, disp, dispC, k, m }
  function openReview(work, meta, measure) {
    rv = { work, meta, contrast: contrastOn(meta.view), view: meta.view, k: 1, m: null, drag: null, msg: '' };
    $('rv').classList.remove('hidden');
    renderReviewBar();
    layoutReview();
    if (measure) startMeasure();
  }
  function closeReview() { $('rv').classList.add('hidden'); rv = null; }
  function layoutReview() {
    const st = $('rvStage'), cv = $('rvCanvas');
    const W = st.clientWidth, H = st.clientHeight, w = rv.work.width, h = rv.work.height;
    const k = Math.min(W / w, H / h), dpr = Math.min(2, window.devicePixelRatio || 1);
    rv.k = k * dpr; rv.dpr = dpr;
    cv.width = Math.round(w * rv.k); cv.height = Math.round(h * rv.k);
    cv.style.width = Math.round(w * k) + 'px'; cv.style.height = Math.round(h * k) + 'px';
    rv.disp = null; rv.dispC = null;
    drawReview();
  }
  function dispBase() {
    const key = rv.contrast ? 'dispC' : 'disp';
    if (!rv[key]) {
      const c = document.createElement('canvas'); c.width = $('rvCanvas').width; c.height = $('rvCanvas').height;
      const x = c.getContext('2d'); x.drawImage(rv.work, 0, 0, c.width, c.height);
      if (rv.contrast && HM) { const id = x.getImageData(0, 0, c.width, c.height); HM.enhanceContrast(id, { strength: 1 }); x.putImageData(id, 0, 0); }
      rv[key] = c;
    }
    return rv[key];
  }
  function renderReviewBar() {
    $('rvContrast').classList.toggle('on', rv.contrast);
    $('rvMeasure').classList.toggle('on', !!rv.m);
    const tl = rv.meta.pitch_deg != null ? `${t('lvl_pitch')} ${Math.round(rv.meta.pitch_deg)}°` : t('lvl_none');
    $('rvInfo').textContent = `${t('pt_no')}${cam.point.point_no} · ${tl}`;
    $('rvViews').innerHTML = ['h', 'down', 'up', 'obl'].map((v) => `<button type="button" class="chip${rv.view === v ? ' sel' : ''}" data-v="${v}">${esc(viewLabel(v))}</button>`).join('');
    $('rvMsg').textContent = rv.msg || '';
    $('rvMeasureBar').classList.toggle('hidden', !rv.m);
    $('rvLenRow').classList.toggle('hidden', !(rv.m && rv.m.mode === 'object'));
    $('rvRot').classList.toggle('hidden', !(rv.m && rv.m.fr));
  }
  $('rvViews').addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (!b) return; rv.view = b.dataset.v; renderReviewBar(); });
  $('rvContrast').addEventListener('click', () => { rv.contrast = !rv.contrast; renderReviewBar(); drawReview(); });
  $('rvRetake').addEventListener('click', () => closeReview());
  $('rvKeep').addEventListener('click', () => {
    const r = rv; closeReview();
    const m = r.m && r.m.fr && r.m.H ? r.m : null;
    queueSave(r.work, Object.assign(r.meta, { view: r.view }), { contrast: r.contrast, m });
  });
  $('rvMeasure').addEventListener('click', () => { if (rv.m) { rv.m = null; rv.msg = ''; renderReviewBar(); drawReview(); } else startMeasure(); });

  // measurement: plane coordinates in cm; H maps plane -> work-canvas px
  const CORN = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  function frameCorners(fr) {
    const c = Math.cos(fr.ang), s = Math.sin(fr.ang);
    return CORN.map(([a, b]) => { const x = a * fr.w / 2, y = b * fr.h / 2; return [fr.cx + x * c - y * s, fr.cy + x * s + y * c]; });
  }
  const toLocal = (fr, P) => { const dx = P[0] - fr.cx, dy = P[1] - fr.cy, c = Math.cos(-fr.ang), s = Math.sin(-fr.ang); return [dx * c - dy * s, dx * s + dy * c]; };
  const fromLocal = (fr, l) => { const c = Math.cos(fr.ang), s = Math.sin(fr.ang); return [fr.cx + l[0] * c - l[1] * s, fr.cy + l[0] * s + l[1] * c]; };
  function initFrame(m) {
    const w = rv.work.width, h = rv.work.height;
    const Hi = HM.invertH(m.H);
    const c = HM.applyH(Hi, w / 2, h / 2), c2 = HM.applyH(Hi, w / 2 + 50, h / 2);
    const ppc = HM.localScale(m.H, c[0], c[1]);
    m.fr = { cx: c[0], cy: c[1], w: Math.max(2, Math.round(0.42 * Math.min(w, h) / ppc)), h: Math.max(2, Math.round(0.6 * Math.min(w, h) / ppc)), ang: Math.atan2(c2[1] - c[1], c2[0] - c[0]) };
  }
  function startMeasure() {
    if (!HM) { toast('measure.js', true); return; }
    rv.msg = t('measure_search'); renderReviewBar();
    setTimeout(() => {
      let det = null;
      try { det = HM.detectCard(rv.work); } catch (_) { det = null; }
      if (det && det.H) {
        rv.m = { mode: 'card', H: det.H, card: det.corners, ppc: det.pxPerCm };
        initFrame(rv.m);
        rv.msg = t('measure_card', { p: fmt1(det.pxPerCm) });
      } else {
        rv.m = { mode: 'object', pts: [], len: Number(lsGet('obj_len') || CARD_CM), H: null, fr: null };
        rv.msg = t('measure_obj');
        $('rvLen').value = rv.m.len;
      }
      if (rv.meta.nadir_deg != null && rv.meta.nadir_deg > 20) rv.msg += ' · ' + t('measure_tilt', { d: Math.round(rv.meta.nadir_deg) });
      renderReviewBar(); drawReview();
    }, 30);
  }
  function objectH() {
    const m = rv.m; if (m.pts.length < 2 || !(m.len > 0)) return;
    const d = Math.hypot(m.pts[1][0] - m.pts[0][0], m.pts[1][1] - m.pts[0][1]);
    if (d < 5) return;
    const s = d / m.len, old = m.H ? m.H[0] : 0;
    m.H = [s, 0, 0, 0, s, 0, 0, 0, 1]; m.ppc = s;
    // keep the frame where it is on the photo: only its size in cm follows the new scale
    if (old && m.fr) { const f = old / s; m.fr.cx *= f; m.fr.cy *= f; m.fr.w *= f; m.fr.h *= f; } else initFrame(m);
  }
  $('rvLen').addEventListener('change', () => { const v = Number(String($('rvLen').value).replace(',', '.')); if (v > 0) { rv.m.len = v; lsSet('obj_len', String(v)); objectH(); drawReview(); } });
  $('rvLenChips').addEventListener('click', (e) => { const b = e.target.closest('[data-l]'); if (!b) return; $('rvLen').value = b.dataset.l; $('rvLen').dispatchEvent(new Event('change')); });
  $('rvRotL').addEventListener('click', () => { rv.m.fr.ang -= 15 * D2R; drawReview(); });
  $('rvRotR').addEventListener('click', () => { rv.m.fr.ang += 15 * D2R; drawReview(); });
  function rulerStep(L) { const minor = L <= 30 ? 1 : L <= 80 ? 2 : L <= 200 ? 5 : 10; return { minor, label: { 1: 5, 2: 10, 5: 25, 10: 50 }[minor] }; }
  // rulers along the top and left sides of the frame, drawn in plane cm and projected through H (perspective-correct)
  function drawMeasureOverlay(ctx, toPx, m, opt) {
    const fr = m.fr, L = Math.max(fr.w, fr.h), bw = Math.max(0.8, Math.min(6, 0.08 * L)), gap = bw * 0.3;
    const P = (lx, ly) => toPx(fromLocal(fr, [lx, ly]));
    const poly = (pts, fill, stroke, lw) => { ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); } };
    const ppx = Math.hypot(...[0, 1].map((i) => P(1, 0)[i] - P(0, 0)[i])) || 1; // px per cm near the centre
    const lw = Math.max(2, opt.lw || ppx * 0.08);
    const x0 = -fr.w / 2, y0 = -fr.h / 2, { minor, label } = rulerStep(L);
    // top ruler
    poly([P(x0, y0 - gap - bw), P(x0 + fr.w, y0 - gap - bw), P(x0 + fr.w, y0 - gap), P(x0, y0 - gap)], 'rgba(255,255,255,0.88)', '#000', Math.max(1, lw * 0.4));
    poly([P(x0 - gap - bw, y0), P(x0 - gap, y0), P(x0 - gap, y0 + fr.h), P(x0 - gap - bw, y0 + fr.h)], 'rgba(255,255,255,0.88)', '#000', Math.max(1, lw * 0.4));
    ctx.strokeStyle = '#000'; ctx.fillStyle = '#000';
    const fs = Math.max(10, bw * ppx * 0.42);
    ctx.font = `700 ${fs}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (let v = 0; v <= fr.w + 1e-6; v += minor) {
      const big = Math.abs(v / label - Math.round(v / label)) < 1e-6, len = big ? 0.6 : 0.32;
      const a = P(x0 + v, y0 - gap), b = P(x0 + v, y0 - gap - bw * len);
      ctx.lineWidth = Math.max(1, lw * (big ? 0.45 : 0.3)); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      if (big && v > 0 && fr.w - v > minor * 0.9) { const q = P(x0 + v, y0 - gap - bw * 0.8); ctx.fillText(String(v), q[0], q[1]); }
    }
    for (let v = 0; v <= fr.h + 1e-6; v += minor) {
      const big = Math.abs(v / label - Math.round(v / label)) < 1e-6, len = big ? 0.6 : 0.32;
      const a = P(x0 - gap, y0 + v), b = P(x0 - gap - bw * len, y0 + v);
      ctx.lineWidth = Math.max(1, lw * (big ? 0.45 : 0.3)); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      if (big && v > 0 && fr.h - v > minor * 0.9) { const q = P(x0 - gap - bw * 0.8, y0 + v); ctx.fillText(String(v), q[0], q[1]); }
    }
    // frame
    ctx.setLineDash([lw * 3, lw * 2]);
    poly(frameCorners(fr).map(toPx), null, '#ffd54f', lw);
    ctx.setLineDash([]);
    // dimension labels
    const lab = (txt, p) => { ctx.font = `800 ${fs * 1.1}px system-ui,sans-serif`; const w = ctx.measureText(txt).width + fs * 0.6; ctx.fillStyle = 'rgba(0,0,0,0.72)'; ctx.fillRect(p[0] - w / 2, p[1] - fs * 0.75, w, fs * 1.5); ctx.fillStyle = '#ffd54f'; ctx.fillText(txt, p[0], p[1]); };
    lab(`${fmt1(fr.w)} ${t('cm')}`, P(0, y0 - gap - bw - bw * 0.9));
    lab(`${fmt1(fr.h)} ${t('cm')}`, P(x0 - gap - bw - bw * 1.6, 0));
  }
  function drawReview() {
    if (!rv) return;
    const cv = $('rvCanvas'), ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(dispBase(), 0, 0);
    const m = rv.m; if (!m) return;
    const k = rv.k, R = 13 * rv.dpr;
    const dot = (p, col) => { ctx.beginPath(); ctx.arc(p[0], p[1], R, 0, 2 * Math.PI); ctx.fillStyle = col; ctx.fill(); ctx.lineWidth = 2 * rv.dpr; ctx.strokeStyle = '#000'; ctx.stroke(); };
    if (m.mode === 'card' && m.card) { ctx.beginPath(); m.card.forEach((p, i) => (i ? ctx.lineTo(p[0] * k, p[1] * k) : ctx.moveTo(p[0] * k, p[1] * k))); ctx.closePath(); ctx.strokeStyle = '#00e5ff'; ctx.lineWidth = 3 * rv.dpr; ctx.stroke(); }
    if (m.mode === 'object') {
      if (m.pts.length === 2) { ctx.beginPath(); ctx.moveTo(m.pts[0][0] * k, m.pts[0][1] * k); ctx.lineTo(m.pts[1][0] * k, m.pts[1][1] * k); ctx.strokeStyle = '#00e5ff'; ctx.lineWidth = 3 * rv.dpr; ctx.stroke(); }
      m.pts.forEach((p) => dot([p[0] * k, p[1] * k], '#00e5ff'));
    }
    if (m.H && m.fr) {
      const toPx = (pl) => { const q = HM.applyH(m.H, pl[0], pl[1]); return [q[0] * k, q[1] * k]; };
      drawMeasureOverlay(ctx, toPx, m, { lw: 2.5 * rv.dpr });
      frameCorners(m.fr).forEach((c) => dot(toPx(c), '#fff'));
      dot(toPx(rotHandle(m.fr)), '#ffd54f');
    }
  }
  const rotHandle = (fr) => fromLocal(fr, [0, fr.h / 2 + Math.max(1, 0.18 * Math.max(fr.w, fr.h))]);
  function evPx(e) { const r = $('rvCanvas').getBoundingClientRect(); return [(e.clientX - r.left) * rv.dpr, (e.clientY - r.top) * rv.dpr]; }
  $('rvCanvas').addEventListener('pointerdown', (e) => {
    if (!rv || !rv.m) return;
    const m = rv.m, k = rv.k, px = evPx(e), raw = [px[0] / k, px[1] / k], near = (q) => Math.hypot(q[0] - px[0], q[1] - px[1]) < 30 * rv.dpr;
    $('rvCanvas').setPointerCapture(e.pointerId);
    if (m.mode === 'object') {
      const i = m.pts.findIndex((p) => near([p[0] * k, p[1] * k]));
      if (i >= 0) { rv.drag = { type: 'pt', i }; return; }
      if (m.pts.length < 2) { m.pts.push(raw); if (m.pts.length === 2) { objectH(); rv.msg = t('measure_frame'); renderReviewBar(); } drawReview(); rv.drag = { type: 'pt', i: m.pts.length - 1 }; return; }
    }
    if (!m.H || !m.fr) return;
    const toPx = (pl) => { const q = HM.applyH(m.H, pl[0], pl[1]); return [q[0] * k, q[1] * k]; };
    const Hi = HM.invertH(m.H), plane = HM.applyH(Hi, raw[0], raw[1]);
    const cs = frameCorners(m.fr);
    const ci = cs.findIndex((c) => near(toPx(c)));
    if (ci >= 0) { rv.drag = { type: 'corner', i: ci, Q: cs[(ci + 2) % 4] }; return; }
    if (near(toPx(rotHandle(m.fr)))) { rv.drag = { type: 'rot' }; return; }
    const l = toLocal(m.fr, plane);
    if (Math.abs(l[0]) <= m.fr.w / 2 && Math.abs(l[1]) <= m.fr.h / 2) rv.drag = { type: 'move', P: plane, c: [m.fr.cx, m.fr.cy] };
  });
  $('rvCanvas').addEventListener('pointermove', (e) => {
    if (!rv || !rv.drag) return;
    const m = rv.m, d = rv.drag, px = evPx(e), raw = [px[0] / rv.k, px[1] / rv.k];
    if (d.type === 'pt') { m.pts[d.i] = raw; objectH(); drawReview(); return; }
    const plane = HM.applyH(HM.invertH(m.H), raw[0], raw[1]), fr = m.fr;
    if (d.type === 'move') { fr.cx = d.c[0] + plane[0] - d.P[0]; fr.cy = d.c[1] + plane[1] - d.P[1]; }
    else if (d.type === 'rot') { fr.ang = Math.atan2(plane[1] - fr.cy, plane[0] - fr.cx) - Math.PI / 2; }
    else if (d.type === 'corner') {
      const c = Math.cos(-fr.ang), s = Math.sin(-fr.ang), dx = plane[0] - d.Q[0], dy = plane[1] - d.Q[1];
      const lx = dx * c - dy * s, ly = dx * s + dy * c;
      fr.w = Math.max(0.5, Math.abs(lx)); fr.h = Math.max(0.5, Math.abs(ly));
      fr.cx = (plane[0] + d.Q[0]) / 2; fr.cy = (plane[1] + d.Q[1]) / 2;
    }
    drawReview();
  });
  const endDrag = () => { if (rv) rv.drag = null; };
  $('rvCanvas').addEventListener('pointerup', endDrag);
  $('rvCanvas').addEventListener('pointercancel', endDrag);

  // ---------- stamp (band below the photo), EXIF, save ----------
  function levelText(meta) {
    if (meta.pitch_deg == null) return meta.view ? viewLabel(meta.view) : t('lvl_none');
    const sp = (x) => (x > 0 ? '+' : '') + Math.round(x);
    if (meta.view === 'down') return `${t('lvl_pitch')} ${sp(meta.pitch_deg)}° (${t('lvl_dev')} ${Math.round(meta.nadir_deg)}°) · ${viewLabel('down')}`;
    return `${t('lvl_pitch')} ${sp(meta.pitch_deg)}° · ${t('lvl_roll')} ${Math.abs(Math.round(meta.roll_deg))}° · ${viewLabel(meta.view)}`;
  }
  function composeFinal(work, meta, opts, info) {
    const w = work.width, h = work.height;
    const fs = Math.max(16, Math.round(w / 58)), lh = Math.round(fs * 1.38), pd = Math.round(fs * 0.6);
    const m = opts.m;
    const size = m ? ` · ${t('st_track')} ${fmt1(Math.max(m.fr.w, m.fr.h))} × ${fmt1(Math.min(m.fr.w, m.fr.h))} ${t('cm')} (${m.mode === 'card' ? t('st_card') : t('st_obj', { l: fmt1(m.len) })})` : '';
    const lines = [
      [`${t('pt_word')} ${t('pt_no')}${info.point_no} · ${t('ph_word')} ${t('ph_no')}${info.seq}`, `  ·  ${info.filename}  ·  ${meta.datetime_local}`],
      [`${meta.latitude != null ? meta.latitude.toFixed(6) + ', ' + meta.longitude.toFixed(6) : 'no GPS'}${meta.accuracy_m != null ? ' ±' + Math.round(meta.accuracy_m) + ' m' : ''}${meta.altitude_m != null ? '  h ' + Math.round(meta.altitude_m) + ' m' : ''}`],
      [`${meta.heading_deg != null ? 'Az ' + Math.round(meta.heading_deg) + '° ' + meta.rumb_en + ' · ' + meta.rumb_ru + ' · ' + meta.rumb_zh + ' (magn.)' : 'Az: n/a'}  ·  ${info.class_code} ${info.class_name}`],
      [levelText(meta) + size + (opts.contrast ? ` · ${t('st_contrast')}` : '')]
    ];
    const bh = lines.length * lh + pd * 2;
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h + bh;
    const ctx = cv.getContext('2d');
    ctx.drawImage(work, 0, 0);
    if (opts.contrast && HM) { const id = ctx.getImageData(0, 0, w, h); HM.enhanceContrast(id, { strength: 1 }); ctx.putImageData(id, 0, 0); }
    if (m) drawMeasureOverlay(ctx, (pl) => HM.applyH(m.H, pl[0], pl[1]), m, { lw: Math.max(3, w / 450) });
    ctx.fillStyle = '#101510'; ctx.fillRect(0, h, w, bh);
    ctx.textBaseline = 'top'; ctx.textAlign = 'left';
    const iconW = lh * 2.6, maxW = w - 2 * pd - iconW;
    lines.forEach((ln, i) => {
      const y = h + pd + i * lh; let x = pd;
      ln.forEach((part, j) => {
        ctx.font = `${i === 0 && j === 0 ? '800' : '400'} ${fs}px system-ui, sans-serif`;
        ctx.fillStyle = i === 3 ? '#b9f6ca' : '#fff';
        ctx.fillText(part, x, y, Math.max(10, maxW - (x - pd))); x += Math.min(ctx.measureText(part).width, maxW);
      });
    });
    // level icon on the right of the band
    const R = lh * 1.1, cx = w - pd - R, cy = h + bh / 2;
    ctx.lineWidth = Math.max(2, fs / 8); ctx.strokeStyle = '#fff';
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, 2 * Math.PI); ctx.stroke();
    if (meta.pitch_deg != null) {
      const ok = meta.view === 'down' ? meta.nadir_deg <= LVL_NADIR_OK : Math.abs(meta.roll_deg) <= LVL_ROLL_OK;
      ctx.strokeStyle = ok ? '#66bb6a' : '#ffd54f'; ctx.fillStyle = ctx.strokeStyle;
      if (meta.view === 'down') { const off = Math.min(R * 0.7, (meta.nadir_deg / 20) * R); ctx.beginPath(); ctx.arc(cx + off * 0.7, cy - off * 0.7, R * 0.28, 0, 2 * Math.PI); ctx.fill(); }
      else { const a = (meta.roll_deg || 0) * D2R; ctx.beginPath(); ctx.moveTo(cx - R * 0.85 * Math.cos(a), cy - R * 0.85 * Math.sin(a)); ctx.lineTo(cx + R * 0.85 * Math.cos(a), cy + R * 0.85 * Math.sin(a)); ctx.stroke(); }
    }
    return cv;
  }
  function addExif(dataUrl, meta, info, opts) {
    if (!window.piexif) return dataUrl;
    try {
      const d = meta.at;
      const exifDate = `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      const zeroth = {}, exif = {}, gps = {};
      const m = opts.m;
      const desc = `Point ${info.point_no} photo ${info.seq}; ${info.class_code}; heading ${meta.heading_deg != null ? Math.round(meta.heading_deg) + ' deg ' + meta.rumb_en + ' (magn.)' : 'n/a'}; pitch ${meta.pitch_deg != null ? Math.round(meta.pitch_deg) : 'n/a'}; roll ${meta.roll_deg != null ? Math.round(meta.roll_deg) : 'n/a'}; view ${meta.view || 'n/a'}; contrast ${opts.contrast ? 1 : 0}` + (m ? `; track ${Math.max(m.fr.w, m.fr.h).toFixed(1)} x ${Math.min(m.fr.w, m.fr.h).toFixed(1)} cm (${m.mode === 'card' ? 'card 5 cm' : 'object ' + m.len + ' cm'})` : '');
      zeroth[piexif.ImageIFD.Make] = APP_NAME; zeroth[piexif.ImageIFD.Software] = `${APP_NAME} PWA v${APP_VERSION}`;
      zeroth[piexif.ImageIFD.Artist] = info.observer; zeroth[piexif.ImageIFD.Copyright] = `(c) ${d.getFullYear()} I. P. Kotlov, IEE RAS`;
      zeroth[piexif.ImageIFD.ImageDescription] = desc;
      zeroth[piexif.ImageIFD.Orientation] = 1;
      exif[piexif.ExifIFD.DateTimeOriginal] = exifDate; exif[piexif.ExifIFD.DateTimeDigitized] = exifDate; exif[piexif.ExifIFD.UserComment] = `${info.filename}; ${desc}`;
      if (meta.latitude != null) {
        gps[piexif.GPSIFD.GPSVersionID] = [2, 3, 0, 0];
        gps[piexif.GPSIFD.GPSLatitudeRef] = meta.latitude >= 0 ? 'N' : 'S'; gps[piexif.GPSIFD.GPSLatitude] = piexif.GPSHelper.degToDmsRational(Math.abs(meta.latitude));
        gps[piexif.GPSIFD.GPSLongitudeRef] = meta.longitude >= 0 ? 'E' : 'W'; gps[piexif.GPSIFD.GPSLongitude] = piexif.GPSHelper.degToDmsRational(Math.abs(meta.longitude));
        if (meta.altitude_m != null) { gps[piexif.GPSIFD.GPSAltitudeRef] = meta.altitude_m >= 0 ? 0 : 1; gps[piexif.GPSIFD.GPSAltitude] = [Math.round(Math.abs(meta.altitude_m) * 100), 100]; }
        if (meta.accuracy_m != null) gps[piexif.GPSIFD.GPSHPositioningError] = [Math.round(meta.accuracy_m * 100), 100];
        gps[piexif.GPSIFD.GPSDateStamp] = `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())}`;
        gps[piexif.GPSIFD.GPSTimeStamp] = [[d.getUTCHours(), 1], [d.getUTCMinutes(), 1], [d.getUTCSeconds(), 1]];
      }
      if (meta.heading_deg != null) { gps[piexif.GPSIFD.GPSImgDirectionRef] = 'M'; gps[piexif.GPSIFD.GPSImgDirection] = [Math.round(meta.heading_deg * 100), 100]; }
      return piexif.insert(piexif.dump({ '0th': zeroth, 'Exif': exif, 'GPS': gps }), dataUrl);
    } catch (e) { return dataUrl; }
  }
  function dataUrlToBlob(u) {
    const [meta, b64] = u.split(',');
    const bin = atob(b64), arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: (meta.match(/data:([^;]+)/) || [])[1] || 'image/jpeg' });
  }
  let saveQ = Promise.resolve(), saving = 0;
  function queueSave(work, meta, opts) {
    const p = cam.point, dd = cam.dd;
    if (p.photo_next == null) p.photo_next = dd.photos.filter((x) => x.point_id === p.id).reduce((mx, x) => Math.max(mx, x.seq || 0), 0) + 1;
    const seq = p.photo_next++;
    dbPut('points', p).catch(() => {});
    saving++; $('camBusy').classList.remove('hidden');
    saveQ = saveQ.then(() => savePhoto(work, meta, opts, p, dd, seq)).catch((e) => setStatus(t('photo_failed', { e: (e && e.message) || e }), true)).finally(() => { if (--saving <= 0) $('camBusy').classList.add('hidden'); });
  }
  async function savePhoto(work, meta, opts, p, dd, seq) {
    await loadScript('vendor/piexif.js').catch(() => {});
    const info = { observer, point_no: p.point_no, seq, filename: `${safeName(observer)}-${fileDate(dayDate(dd.day))}-${p.point_no}-${seq}.jpg`, class_code: habitatCode(p), class_name: className(p) };
    const cv = composeFinal(work, meta, opts, info);
    const blob = dataUrlToBlob(addExif(cv.toDataURL('image/jpeg', JPEG_Q), meta, info, opts));
    const m = opts.m;
    const rec = {
      observer, date_local: dd.day, point_id: p.id, point_no: p.point_no, seq, filename: info.filename, datetime_utc: meta.datetime_utc,
      latitude: meta.latitude, longitude: meta.longitude, altitude_m: meta.altitude_m, accuracy_m: meta.accuracy_m,
      heading_deg: meta.heading_deg, rumb_en: meta.rumb_en, rumb_ru: meta.rumb_ru, rumb_zh: meta.rumb_zh,
      pitch_deg: meta.pitch_deg, roll_deg: meta.roll_deg, view: meta.view, contrast: !!opts.contrast,
      track_length_cm: m ? Math.max(m.fr.w, m.fr.h) : null, track_width_cm: m ? Math.min(m.fr.w, m.fr.h) : null,
      scale_ref: m ? m.mode : 'none', scale_px_per_cm: m ? m.ppc : null, width_px: cv.width, height_px: cv.height, blob
    };
    rec.id = await dbAdd('photos', rec);
    dd.photos.push(rec);
    vibrate(40);
    if (dd === T) { refreshPhotoUi(p.id); mirrorFiles(); }
    if (dd === V) renderPointList();
    try { await outboxPut(`${dayDir(dd.day)}/photos/${info.filename}`, blob); } catch (_) {}
    markDirty('data', dd.day);
    drawCamOverlay();
    if (ed && ed.p === p) renderEdit();
    const msg = t('photo_saved', { f: info.filename }) + (meta.heading_deg != null ? ` (${Math.round(meta.heading_deg)}° ${rumbLabel(rumbOf(meta.heading_deg))})` : '') + (m ? ` · ${fmt1(rec.track_length_cm)} × ${fmt1(rec.track_width_cm)} ${t('cm')}` : '');
    setStatus(msg); statusHold = Date.now() + 5000;
    if (!$('camModal').classList.contains('hidden')) toast(msg);
  }
  $('takePhoto').addEventListener('click', () => openCamera());

  // ---------- share: ZIP of the day shown, then Web Share ----------
  const canShareFiles = (files) => !!(navigator.share && navigator.canShare && navigator.canShare({ files }));
  function shareFiles(files, title) {
    return navigator.share({ files, title })
      .then(() => setStatus(t('shared', { f: files.length === 1 ? files[0].name : files.length })))
      .catch((e) => { if (e && e.name === 'AbortError') setStatus(t('share_cancel')); else setStatus(t('share_fail', { e: (e && e.message) || e }), true); });
  }
  $('share').addEventListener('click', async () => {
    if (!observer) return;
    const name = `${fileBase(V.day)}.zip`;
    setStatus(t('zip_building'));
    const blob = await buildZipBlob(V);
    downloadBlob(blob, name);
    setStatus(t('zip_saved', { f: name }));
    const zipFile = new File([blob], name, { type: 'application/zip' });
    if (canShareFiles([zipFile])) {
      try { await navigator.share({ files: [zipFile], title: name }); setStatus(t('shared', { f: name })); return; }
      catch (e) { if (e && e.name === 'AbortError') { setStatus(t('share_cancel')); return; } }
    }
    $('shareModal').classList.remove('hidden');
  });
  $('sharePoints').addEventListener('click', () => {
    $('shareModal').classList.add('hidden');
    const b = fileBase(V.day);
    const files = [
      new File([buildCsv(V)], `${b}.csv`, { type: 'text/csv' }),
      new File([buildAnimalsCsv(V)], `${b}-animals.csv`, { type: 'text/csv' }),
      new File([buildSnowCsv(V)], `${b}-snow.csv`, { type: 'text/csv' })
    ];
    if (!canShareFiles(files)) { setStatus(t('share_unsupported'), true); return; }
    shareFiles(files, b);
  });
  $('sharePhotos').addEventListener('click', () => {
    $('shareModal').classList.add('hidden');
    const p = V === T ? selectedPoint() : V.points[V.points.length - 1];
    const files = V.photos.filter((x) => p && x.point_id === p.id).map((x) => new File([x.blob], x.filename, { type: 'image/jpeg' }));
    if (!files.length) { setStatus(t('no_photos'), true); return; }
    if (!canShareFiles(files)) { setStatus(t('share_unsupported'), true); return; }
    shareFiles(files, `${fileBase(V.day)} ${t('pt_no')}${p.point_no}`);
  });
  $('shareCancel').addEventListener('click', () => $('shareModal').classList.add('hidden'));

  // ---------- service worker ----------
  if ('serviceWorker' in navigator && window.isSecureContext) {
    let updateWorker = null;
    let reloadAfterUpdate = false;
    const showUpdate = (worker) => {
      if (!worker || worker === navigator.serviceWorker.controller) return;
      updateWorker = worker;
      $('updateBar').classList.remove('hidden');
    };
    const watchInstallingWorker = (worker) => {
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) showUpdate(worker);
      });
    };
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
        if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
        watchInstallingWorker(reg.installing);
        reg.addEventListener('updatefound', () => watchInstallingWorker(reg.installing));
        const check = () => {
          if (navigator.onLine) reg.update().catch(() => setStatus(t('update_check_failed'), true));
        };
        check();
        window.addEventListener('online', check);
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
        setInterval(check, 3 * 60 * 60 * 1000);
      }).catch(() => setStatus(t('update_check_failed'), true));
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloadAfterUpdate) location.reload();
      });
    });
    $('updateNow').addEventListener('click', () => {
      if (!updateWorker) return;
      reloadAfterUpdate = true;
      $('updateNow').disabled = true;
      updateWorker.postMessage({ type: 'SKIP_WAITING' });
    });
  }

  // ---------- boot ----------
  applyLang();
  (async function boot() {
    try { db = await openDb(); } catch (e) { setStatus(t('db_fail', { e: e.message }), true); return; }
    await Promise.all([initOpfs(), initSync(), loadStoredDb()]);
    refreshDynamicTexts(); showVersion();
    $('dateLabel').textContent = todayKey();
    showObserverModal();
    idle(() => refreshHabitatDb(true), 5000);
    setInterval(() => refreshHabitatDb(false), 30 * 60000);
  })();
  window.__hf = { get T() { return T; }, get V() { return V; }, cam, HM, openReview, viewOf, composeFinal, enqueueAllLocalData }; // test hook
})();
