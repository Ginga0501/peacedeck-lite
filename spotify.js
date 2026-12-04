// Spotify Web API client for PeaceDeck Lite.
// Auth: Authorization Code + PKCE, redirecting back to this page. Tokens live in localStorage on this Chromebook only.
'use strict';

const SpotifyApi = (() => {
  const SCOPES = 'playlist-read-private user-library-read user-read-recently-played user-read-playback-state user-modify-playback-state streaming user-read-email user-read-private';
  const K = { client: 'pd.clientId', refresh: 'pd.refresh', access: 'pd.access', until: 'pd.until', scope: 'pd.scope', verifier: 'pd.verifier', state: 'pd.state' };

  const store = {
    get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
    set(k, v) { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch { /* private mode */ } },
  };

  const redirectUri = () => location.origin + location.pathname;
  const clientId = () => store.get(K.client).trim();
  const loggedIn = () => !!(clientId() && store.get(K.refresh));

  function b64url(bytes) {
    let s = '';
    for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function randomString(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); }

  async function login() {
    if (!clientId()) throw new Error('設定でSpotifyのクライアントIDを入れてね');
    if (!/^[0-9a-f]{32}$/i.test(clientId())) throw new Error('クライアントIDは32文字の英数字だよ。Spotify for Developers のアプリの「Client ID」を貼ってね');
    const verifier = randomString(64);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = randomString(16);
    store.set(K.verifier, verifier); store.set(K.state, state);
    const q = new URLSearchParams({
      response_type: 'code', client_id: clientId(), scope: SCOPES, redirect_uri: redirectUri(),
      code_challenge_method: 'S256', code_challenge: challenge, state,
    });
    location.assign('https://accounts.spotify.com/authorize?' + q);
  }

  function logout() { [K.refresh, K.access, K.until, K.scope].forEach(k => store.set(k, '')); }

  async function tokenRequest(body) {
    const r = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId(), ...body }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (j.error === 'invalid_grant') logout();
      throw new Error('Spotifyの認証に失敗: ' + (j.error_description || j.error || r.status));
    }
    store.set(K.access, j.access_token);
    store.set(K.until, String(Date.now() + (j.expires_in - 60) * 1000));
    if (j.refresh_token) store.set(K.refresh, j.refresh_token);
    if (j.scope) store.set(K.scope, j.scope);
    return j.access_token;
  }

  // Call once on load: finishes a login redirect (?code=…) if there is one. Returns true when it did.
  async function handleRedirect() {
    const p = new URLSearchParams(location.search);
    if (!p.has('code') && !p.has('error')) return false;
    history.replaceState(null, '', redirectUri());
    if (p.get('error')) throw new Error('ログインがキャンセルされたよ（' + p.get('error') + '）');
    if (p.get('state') !== store.get(K.state)) throw new Error('ログインの確認に失敗（state不一致）。もう一度試してね');
    await tokenRequest({ grant_type: 'authorization_code', code: p.get('code'), redirect_uri: redirectUri(), code_verifier: store.get(K.verifier) });
    store.set(K.verifier, ''); store.set(K.state, '');
    return true;
  }

  let refreshing = null;
  async function token() {
    const until = +store.get(K.until) || 0;
    const t = store.get(K.access);
    if (t && Date.now() < until) return t;
    if (!store.get(K.refresh)) throw new Error('ログインしてね');
    refreshing = refreshing || tokenRequest({ grant_type: 'refresh_token', refresh_token: store.get(K.refresh) }).finally(() => { refreshing = null; });
    return refreshing;
  }

  // Returns parsed JSON, null for 204/empty, throws Error with .status on failure.
  async function api(path, { method = 'GET', body, query } = {}) {
    const url = new URL(path.startsWith('http') ? path : 'https://api.spotify.com/v1' + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(url, {
        method, headers: { Authorization: 'Bearer ' + await token(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status === 401 && attempt === 0) { store.set(K.until, '0'); continue; }
      if (r.status === 429 && attempt === 0) { await new Promise(res => setTimeout(res, 1000 * (+r.headers.get('Retry-After') || 1))); continue; }
      const text = await r.text();
      const j = text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null;
      if (!r.ok) {
        const e = new Error((j && j.error && (j.error.message || j.error)) || ('HTTP ' + r.status));
        e.status = r.status; e.reason = j && j.error && j.error.reason;
        throw e;
      }
      return j;
    }
  }

  return {
    redirectUri, clientId, loggedIn, login, logout, handleRedirect, api, token,
    // Logins from before the in-app player lack the "streaming" scope; null = not known yet.
    canStream() { const sc = store.get(K.scope); return sc ? sc.split(' ').includes('streaming') : null; },
    setClientId(v) { store.set(K.client, (v || '').trim()); },
  };
})();
