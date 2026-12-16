/* Baidu Netdisk OAuth + upload adapter for Habitat/Footprint v47.
 * No server: implicit OAuth in the browser. Access tokens are never logged.
 * Baidu restricts writes to /apps/<application name>/.
 */
(function (root) {
  'use strict';
  const APP_KEY = 'bWLTXniR3lbqYvU8TmRTEYHtTr0CmQD9'; // public AppKey, not SecretKey
  const APP_DIR = '/apps/野外调查记录APP';
  const API = 'https://pan.baidu.com/rest/2.0/xpan/file';
  const LOCATE = 'https://d.pcs.baidu.com/rest/2.0/pcs/file';
  const UPLOAD_PATH = '/rest/2.0/pcs/superfile2';
  const BLOCK = 4 * 1024 * 1024;
  const STATE_PREFIX = 'hf_baidu_oauth_';
  const STATE_TTL = 30 * 60 * 1000;

  // localStorage survives the browser being suspended while the Baidu login
  // page is open (sessionStorage did not on the Chinese test phones).
  function saveState(state) {
    localStorage.setItem(STATE_PREFIX + 'state', JSON.stringify({ s: state, at: Date.now() }));
  }
  function takeState() {
    const key = STATE_PREFIX + 'state';
    try {
      const raw = localStorage.getItem(key);
      localStorage.removeItem(key);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj.s !== 'string' || Date.now() - obj.at > STATE_TTL) return null;
      return obj.s;
    } catch (_) { return null; }
  }
  function clearState() { try { localStorage.removeItem(STATE_PREFIX + 'state'); } catch (_) {} }

  function authorizeUrl(redirectUri) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const state = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    saveState(state);
    const url = new URL('https://openapi.baidu.com/oauth/2.0/authorize');
    url.searchParams.set('response_type', 'token');
    url.searchParams.set('client_id', APP_KEY);
    url.searchParams.set('redirect_uri', redirectUri || (location.origin + location.pathname));
    url.searchParams.set('scope', 'basic,netdisk');
    url.searchParams.set('state', state);
    url.searchParams.set('display', 'page');
    return url.toString();
  }

  // Returns {token, expiresAt} for a Baidu callback, null for a normal page
  // load, or throws an Error for a failed/mismatched authorization.
  function readCallback() {
    const hash = new URLSearchParams(location.hash.slice(1));
    if (!hash.has('access_token') && !hash.has('error')) return null;
    const state = takeState();
    const returned = hash.get('state');
    const error = hash.get('error_description') || hash.get('error');
    const token = hash.get('access_token');
    history.replaceState(null, '', location.pathname + location.search);
    if (!state || returned !== state) { const e = new Error('state'); e.code = 'state'; throw e; }
    if (error) { const e = new Error(error); e.code = 'oauth'; throw e; }
    if (!token) { const e = new Error('token'); e.code = 'token'; throw e; }
    const seconds = Number(hash.get('expires_in'));
    return { token, expiresAt: Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 30 * 86400) * 1000 };
  }

  // Compact MD5 (public-domain algorithm by Joseph Myers, adapted as an async
  // Blob hash). Baidu requires lowercase MD5 of every 4 MB block.
  function md5(bytes) {
    function add(x, y) { return (x + y) | 0; }
    function rol(n, c) { return (n << c) | (n >>> (32 - c)); }
    function cmn(q, a, b, x, s, t) { return add(rol(add(add(a, q), add(x, t)), s), b); }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }
    const n = bytes.length, total = ((n + 72) >> 6) << 4;
    const words = new Uint32Array(total + 2);
    for (let i = 0; i < n; i++) words[i >> 2] |= bytes[i] << ((i % 4) << 3);
    words[n >> 2] |= 0x80 << ((n % 4) << 3);
    // The 64-bit bit length occupies the last two words of the final block.
    words[total - 2] = (n * 8) >>> 0;
    words[total - 1] = Math.floor(n / 0x20000000);
    let a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (let i = 0; i < total; i += 16) {
      const oa = a, ob = b, oc = c, od = d;
      a = ff(a, b, c, d, words[i], 7, -680876936); d = ff(d, a, b, c, words[i + 1], 12, -389564586);
      c = ff(c, d, a, b, words[i + 2], 17, 606105819); b = ff(b, c, d, a, words[i + 3], 22, -1044525330);
      a = ff(a, b, c, d, words[i + 4], 7, -176418897); d = ff(d, a, b, c, words[i + 5], 12, 1200080426);
      c = ff(c, d, a, b, words[i + 6], 17, -1473231341); b = ff(b, c, d, a, words[i + 7], 22, -45705983);
      a = ff(a, b, c, d, words[i + 8], 7, 1770035416); d = ff(d, a, b, c, words[i + 9], 12, -1958414417);
      c = ff(c, d, a, b, words[i + 10], 17, -42063); b = ff(b, c, d, a, words[i + 11], 22, -1990404162);
      a = ff(a, b, c, d, words[i + 12], 7, 1804603682); d = ff(d, a, b, c, words[i + 13], 12, -40341101);
      c = ff(c, d, a, b, words[i + 14], 17, -1502002290); b = ff(b, c, d, a, words[i + 15], 22, 1236535329);
      a = gg(a, b, c, d, words[i + 1], 5, -165796510); d = gg(d, a, b, c, words[i + 6], 9, -1069501632);
      c = gg(c, d, a, b, words[i + 11], 14, 643717713); b = gg(b, c, d, a, words[i], 20, -373897302);
      a = gg(a, b, c, d, words[i + 5], 5, -701558691); d = gg(d, a, b, c, words[i + 10], 9, 38016083);
      c = gg(c, d, a, b, words[i + 15], 14, -660478335); b = gg(b, c, d, a, words[i + 4], 20, -405537848);
      a = gg(a, b, c, d, words[i + 9], 5, 568446438); d = gg(d, a, b, c, words[i + 14], 9, -1019803690);
      c = gg(c, d, a, b, words[i + 3], 14, -187363961); b = gg(b, c, d, a, words[i + 8], 20, 1163531501);
      a = gg(a, b, c, d, words[i + 13], 5, -1444681467); d = gg(d, a, b, c, words[i + 2], 9, -51403784);
      c = gg(c, d, a, b, words[i + 7], 14, 1735328473); b = gg(b, c, d, a, words[i + 12], 20, -1926607734);
      a = hh(a, b, c, d, words[i + 5], 4, -378558); d = hh(d, a, b, c, words[i + 8], 11, -2022574463);
      c = hh(c, d, a, b, words[i + 11], 16, 1839030562); b = hh(b, c, d, a, words[i + 14], 23, -35309556);
      a = hh(a, b, c, d, words[i + 1], 4, -1530992060); d = hh(d, a, b, c, words[i + 4], 11, 1272893353);
      c = hh(c, d, a, b, words[i + 7], 16, -155497632); b = hh(b, c, d, a, words[i + 10], 23, -1094730640);
      a = hh(a, b, c, d, words[i + 13], 4, 681279174); d = hh(d, a, b, c, words[i], 11, -358537222);
      c = hh(c, d, a, b, words[i + 3], 16, -722521979); b = hh(b, c, d, a, words[i + 6], 23, 76029189);
      a = hh(a, b, c, d, words[i + 9], 4, -640364487); d = hh(d, a, b, c, words[i + 12], 11, -421815835);
      c = hh(c, d, a, b, words[i + 15], 16, 530742520); b = hh(b, c, d, a, words[i + 2], 23, -995338651);
      a = ii(a, b, c, d, words[i], 6, -198630844); d = ii(d, a, b, c, words[i + 7], 10, 1126891415);
      c = ii(c, d, a, b, words[i + 14], 15, -1416354905); b = ii(b, c, d, a, words[i + 5], 21, -57434055);
      a = ii(a, b, c, d, words[i + 12], 6, 1700485571); d = ii(d, a, b, c, words[i + 3], 10, -1894986606);
      c = ii(c, d, a, b, words[i + 10], 15, -1051523); b = ii(b, c, d, a, words[i + 1], 21, -2054922799);
      a = ii(a, b, c, d, words[i + 8], 6, 1873313359); d = ii(d, a, b, c, words[i + 15], 10, -30611744);
      c = ii(c, d, a, b, words[i + 6], 15, -1560198380); b = ii(b, c, d, a, words[i + 13], 21, 1309151649);
      a = ii(a, b, c, d, words[i + 4], 6, -145523070); d = ii(d, a, b, c, words[i + 11], 10, -1120210379);
      c = ii(c, d, a, b, words[i + 2], 15, 718787259); b = ii(b, c, d, a, words[i + 9], 21, -343485551);
      a = add(a, oa); b = add(b, ob); c = add(c, oc); d = add(d, od);
    }
    const out = new Uint8Array(16), nums = [a, b, c, d];
    for (let i = 0; i < 16; i++) out[i] = (nums[i >> 2] >>> ((i % 4) << 3)) & 255;
    return Array.from(out, (x) => x.toString(16).padStart(2, '0')).join('');
  }

  async function fetchT(url, opts, ms) {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), ms) : null;
    try { return await fetch(url, Object.assign({}, opts, ac ? { signal: ac.signal } : {})); }
    catch (e) { if (e && e.name === 'AbortError') throw new Error('timeout'); throw e; }
    finally { if (timer) clearTimeout(timer); }
  }
  function authError(what) { return new H32Sync.AuthError(what); }
  async function jsonResponse(r, what) {
    if (r.status === 401 || r.status === 403) throw authError(what + ' ' + r.status);
    if (!r.ok) throw new Error(`${what}: HTTP ${r.status}`);
    const j = await r.json();
    const code = j.errno !== undefined ? j.errno : j.error_code;
    if (code === -6 || code === 110 || code === 20016 || code === 20017 || code === 31045) throw authError(what + ' token');
    if (code !== undefined && code !== 0) throw new Error(`${what}: errno ${code} ${j.errmsg || j.error_msg || ''}`);
    return j;
  }
  async function post(method, token, body, extraQuery) {
    const q = new URLSearchParams(Object.assign({ method, access_token: token }, extraQuery || {}));
    const r = await fetchT(`${API}?${q}`, { method: 'POST', body: new URLSearchParams(body) }, 45000);
    return jsonResponse(r, method);
  }

  function createAdapter(token, rootDir) {
    const base = (rootDir || APP_DIR).replace(/\/+$/, '');
    // Only Baidu's application directory is guaranteed to exist. The project
    // root below it (IPEE/Habitat32) must be created on the first upload.
    const dirs = new Set(['/apps', APP_DIR]);
    const full = (path) => base + '/' + String(path).replace(/^\/+/, '');
    async function ensureDir(dir) {
      const target = full(dir || '');
      const parts = target.split('/').filter(Boolean);
      let cur = '';
      for (const part of parts) {
        cur += '/' + part;
        if (dirs.has(cur)) continue;
        const q = new URLSearchParams({ method: 'create', access_token: token });
        const r = await fetchT(`${API}?${q}`, { method: 'POST', body: new URLSearchParams({ path: cur, isdir: '1', rtype: '0' }) }, 30000);
        if (r.status === 401 || r.status === 403) throw authError('mkdir ' + r.status);
        if (!r.ok) throw new Error(`mkdir: HTTP ${r.status}`);
        const j = await r.json();
        if (j.errno !== 0 && j.errno !== -8) {
          if ([-6, 110, 20016, 20017, 31045].includes(j.errno)) throw authError('mkdir token');
          throw new Error(`mkdir ${cur}: errno ${j.errno}`);
        }
        dirs.add(cur);
      }
    }
    async function uploadOne(path, blob) {
      const target = full(path);
      await ensureDir(target.slice(base.length + 1, target.lastIndexOf('/')));
      const size = blob.size || 0;
      const blockCount = Math.max(1, Math.ceil(size / BLOCK));
      const blockList = [];
      for (let i = 0; i < blockCount; i++) {
        const buf = new Uint8Array(await blob.slice(i * BLOCK, Math.min(size, (i + 1) * BLOCK)).arrayBuffer());
        blockList.push(md5(buf));
      }
      const blocksJson = JSON.stringify(blockList);
      const pre = await post('precreate', token, { path: target, size: String(size), isdir: '0', autoinit: '1', rtype: '3', block_list: blocksJson });
      // return_type=2 means an instant upload: the file already exists on Baidu.
      if (pre.return_type === 2) return;
      if (!pre.uploadid) throw new Error('precreate: no uploadid');
      // For return_type=1 Baidu defines an empty block_list as [0].
      const needed = pre.return_type === 1 && Array.isArray(pre.block_list)
        ? (pre.block_list.length ? pre.block_list : [0])
        : Array.from({ length: blockCount }, (_, i) => i);
      if (needed.some((i) => !Number.isInteger(i) || i < 0 || i >= blockCount)) throw new Error('precreate: invalid block_list');
      // Baidu requires a fresh upload host for each precreate task.
      const locateQ = new URLSearchParams({ method: 'locateupload', appid: '250528', access_token: token, path: target, uploadid: pre.uploadid, upload_version: '2.0' });
      const located = await jsonResponse(await fetchT(`${LOCATE}?${locateQ}`, {}, 30000), 'locateupload');
      const server = (located.servers || []).map((s) => s && s.server).find((s) => /^https:\/\//.test(s || ''));
      if (!server) throw new Error('locateupload: no HTTPS server');
      for (const i of needed) {
        const part = blob.slice(i * BLOCK, Math.min(size, (i + 1) * BLOCK));
        const form = new FormData(); form.append('file', part, 'blob');
        const q = new URLSearchParams({ method: 'upload', access_token: token, type: 'tmpfile', path: target, uploadid: pre.uploadid, partseq: String(i) });
        const r = await fetchT(server.replace(/\/+$/, '') + `${UPLOAD_PATH}?${q}`, { method: 'POST', body: form }, Math.max(90000, part.size / 5));
        const j = await jsonResponse(r, 'block ' + i);
        if (j.md5 && j.md5.toLowerCase() !== blockList[i]) throw new Error(`block ${i}: MD5 mismatch`);
      }
      await post('create', token, { path: target, size: String(size), isdir: '0', rtype: '3', uploadid: pre.uploadid, block_list: blocksJson });
    }
    async function deleteOne(path) {
      const q = new URLSearchParams({ method: 'filemanager', opera: 'delete', access_token: token, async: '0' });
      const r = await fetchT(`${API}?${q}`, { method: 'POST', body: new URLSearchParams({ filelist: JSON.stringify([full(path)]) }) }, 30000);
      if (r.status === 401 || r.status === 403) throw authError('delete ' + r.status);
      if (!r.ok) throw new Error(`delete: HTTP ${r.status}`);
      const j = await r.json();
      if (j.errno === -9 || j.errno === 31066) return;
      if ([-6, 110, 20016, 20017, 31045].includes(j.errno)) throw authError('delete token');
      if (j.errno !== undefined && j.errno !== 0) throw new Error(`delete: errno ${j.errno}`);
      const bad = (j.info || []).filter((x) => x && x.errno && x.errno !== -9 && x.errno !== 31066);
      if (bad.length) throw new Error(`delete item: errno ${bad[0].errno}`);
    }
    return { id: 'baidu', ensureDir, uploadOne, deleteOne };
  }

  root.H32Baidu = { APP_KEY, APP_DIR, STATE_TTL, authorizeUrl, readCallback, createAdapter, md5, clearState };
})(typeof self !== 'undefined' ? self : window);
