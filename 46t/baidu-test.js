(function () {
  'use strict';

  const APP_KEY_STORAGE = 'hf46t-baidu-app-key';
  const STATE_STORAGE = 'hf46t-baidu-oauth-state';
  const STATE_TTL = 30 * 60 * 1000;
  const appKeyInput = document.getElementById('baiduAppKey');
  const result = document.getElementById('baiduResult');
  const authorizeButton = document.getElementById('baiduAuthorize');
  const clearButton = document.getElementById('baiduClear');
  const strings = window.H32_I18N || {};

  function tr(key, params) {
    const lang = localStorage.getItem('hf46t_lang') || 'ru';
    const source = strings[lang] || strings.ru || {};
    let text = source[key] || (strings.ru && strings.ru[key]) || key;
    if (params) {
      Object.keys(params).forEach((name) => {
        text = text.split('{' + name + '}').join(String(params[name]));
      });
    }
    return text;
  }

  function show(key, params, isError) {
    result.textContent = tr(key, params);
    result.style.color = isError ? '#ff8a80' : '';
  }

  function saveState(state) {
    localStorage.setItem(STATE_STORAGE, JSON.stringify({ s: state, at: Date.now() }));
  }
  function takeState() {
    try {
      const raw = localStorage.getItem(STATE_STORAGE);
      localStorage.removeItem(STATE_STORAGE);
      if (!raw) return null;
      const saved = JSON.parse(raw);
      return saved && typeof saved.s === 'string' && Date.now() - saved.at <= STATE_TTL ? saved.s : null;
    } catch (_) { return null; }
  }
  function clearState() { localStorage.removeItem(STATE_STORAGE); }

  function clearOAuthParameters() {
    history.replaceState(null, '', location.pathname + location.search);
  }

  function handleCallback() {
    const fragment = new URLSearchParams(location.hash.slice(1));
    const query = new URLSearchParams(location.search);
    const queryToken = query.has('access_token');
    const hasCallback = fragment.has('access_token') || fragment.has('error') ||
      queryToken || query.has('error');
    if (!hasCallback) return;

    if (queryToken) {
      clearOAuthParameters();
      clearState();
      show('baidu_query_token', null, true);
      return;
    }

    const params = new URLSearchParams(query);
    fragment.forEach((value, key) => {
      if (!params.has(key)) params.set(key, value);
    });
    const expectedState = takeState();
    const returnedState = params.get('state');
    const token = fragment.get('access_token');
    const error = params.get('error_description') || params.get('error');
    const expiresIn = Number(params.get('expires_in'));
    clearOAuthParameters();

    if (!expectedState || returnedState !== expectedState) {
      show('baidu_state_error', null, true);
    } else if (error) {
      show('baidu_error', { error }, true);
    } else if (!token) {
      show('baidu_no_token', null, true);
    } else {
      show('baidu_ok', { days: Number.isFinite(expiresIn) && expiresIn > 0
        ? Math.max(1, Math.round(expiresIn / 86400))
        : '?' });
    }
  }

  function startAuthorization() {
    const clientId = appKeyInput.value.trim();
    if (!clientId) {
      show('baidu_missing_key', null, true);
      return;
    }

    try {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const state = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(APP_KEY_STORAGE, clientId);
      saveState(state);

      const redirectUri = location.origin + location.pathname;
      const authUrl = new URL('https://openapi.baidu.com/oauth/2.0/authorize');
      authUrl.searchParams.set('response_type', 'token');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('scope', 'basic,netdisk');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('display', 'page');
      location.assign(authUrl.toString());
    } catch (e) {
      clearState();
      show('baidu_start_error', { error: e && e.message ? e.message : String(e) }, true);
    }
  }

  function clearTest() {
    localStorage.removeItem(APP_KEY_STORAGE);
    clearState();
    appKeyInput.value = '';
    show('baidu_idle');
  }

  try {
    appKeyInput.value = localStorage.getItem(APP_KEY_STORAGE) || '';
    handleCallback();
  } catch (e) {
    show('baidu_start_error', { error: e && e.message ? e.message : String(e) }, true);
  }

  authorizeButton.addEventListener('click', startAuthorization);
  clearButton.addEventListener('click', clearTest);
})();
