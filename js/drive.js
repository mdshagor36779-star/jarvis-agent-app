/**
 * Real Google Drive Cloud Storage Server for JARVIS STORAGE.
 *
 * Uses real Google OAuth 2.0 in the system browser (never embedded WebView),
 * supports both Web redirect & Android APK deep-link callback (com.jarvis.agent://oauth2redirect),
 * creates an organized server hierarchy (Projects, Models/2D, Models/3D, App Data,
 * Documents, Media, Downloads, Backups), and organizes existing Drive files.
 */
const CLIENT_KEY = 'jarvis_gdrive_client_id';
const SECRET_KEY = 'jarvis_gdrive_client_secret';
const LOOPBACK_URI_KEY = 'jarvis_gdrive_loopback_uri';
const REDIRECT_MODE_KEY = 'jarvis_gdrive_redirect_mode'; // 'loopback' | 'web_relay' | 'custom_scheme'
const TOKEN_KEY = 'jarvis_gdrive_token';
const STATE_KEY = 'jarvis_gdrive_oauth_state';
const VERIFIER_KEY = 'jarvis_gdrive_pkce_verifier';
const FLOW_KEY = 'jarvis_gdrive_oauth_flow';
const RETURN_KEY = 'jarvis_gdrive_return';
const SILENT_RETRY_KEY = 'jarvis_gdrive_silent_retry_at';
// Stable Google account identity. Kept separately from the access token so a
// silent refresh / app restart still recognises the SAME account and preserves
// its installed tools. Cleared only on real sign-out.
const ACCOUNT_ID_KEY = 'jarvis_drive_account_id';
const ACCOUNT_EMAIL_KEY = 'jarvis_drive_account_email';
// Persisted cache: opening the app shows the last known Drive folders/files
// instantly, then refreshes from the network in the background.
const LIST_CACHE_KEY = 'jarvis_gdrive_list_cache_v1';
const STRUCT_CACHE_KEY = 'jarvis_gdrive_struct_cache_v1';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'JARVIS STORAGE';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const WEB_RELAY_URI = 'https://mdshagor36779-star.github.io/jarvis-agent-app/';
const APK_SCHEME_URI = 'com.jarvis.assistant.android://oauth2redirect';

const JARVIS_FOLDERS = [
  'Projects',
  'Models',
  'Models/3D',
  'Models/2D',
  'App Data',
  'Documents',
  'Media',
  'Media/Images',
  'Media/Audio',
  'Media/Video',
  'Downloads',
  'Backups',
  'Tools',
];

let folderCache = null;
const folderInflight = new Map();
let rootInflight = null;
const dirCache = new Map();
const listCache = new Map();
const oauthListeners = new Set();
let silentReconnectPromise = null;

function persistListCache() {
  try {
    const obj = {};
    for (const [k, v] of listCache) obj[k] = { at: v.at, items: v.items };
    localStorage.setItem(LIST_CACHE_KEY, JSON.stringify(obj));
  } catch { /* storage full or disabled: in-memory cache still works */ }
}
function hydrateListCache() {
  try {
    const obj = JSON.parse(localStorage.getItem(LIST_CACHE_KEY) || 'null');
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      // Restore the real timestamp. Non-forced reads intentionally use a long
      // TTL (see list()) so the last known files appear even if the user opens
      // JARVIS STORAGE minutes after unlocking the app; real refreshes pass
      // force:true and always go to Drive.
      if (Array.isArray(v?.items)) listCache.set(k, { at: Number(v.at) || Date.now(), items: v.items });
    }
  } catch { /* ignore */ }
}
function persistStruct(root, folders, at) {
  try { localStorage.setItem(STRUCT_CACHE_KEY, JSON.stringify({ root, folders, at })); } catch {}
}
function clearPersistedCache() {
  try {
    localStorage.removeItem(LIST_CACHE_KEY);
    localStorage.removeItem(STRUCT_CACHE_KEY);
  } catch {}
}
hydrateListCache();

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback; } catch { return fallback; }
}

function isApkRuntime() {
  return !!(window.JarvisNative && typeof window.JarvisNative.openExternal === 'function')
    || (location.protocol === 'https:' && location.hostname === 'localhost')
    || location.protocol === 'capacitor:';
}

function currentTokenObj() {
  return readJson(TOKEN_KEY, null);
}

function jwtSubject(token) {
  try {
    const p = String(token || '').split('.');
    if (p.length < 2) return '';
    const json = atob(p[1].replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(decodeURIComponent(json.split('').map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join('')));
    return String(payload.sub || payload.email || payload.user_id || '');
  } catch { return ''; }
}

function currentToken() {
  const t = currentTokenObj();
  if (!t?.access_token) return null;
  if (t.expires_at && Date.now() > t.expires_at - 10_000) return null;
  return t.access_token;
}

function clearAllDriveCaches() {
  // A NEW Google account must not reuse folder IDs from the previous account.
  // Stale cached root/subfolder IDs make ensureStructure() "find" folders that
  // do not exist in the new Drive, so folder creation fails with 404.
  folderCache = null;
  dirCache.clear();
  listCache.clear();
  rootInflight = null;
  folderInflight.clear();
  clearPersistedCache();
  try {
    const self = (typeof Drive !== 'undefined') ? Drive : null;
    if (self) { self._structureReadyAt = 0; self._lastFolders = null; self._structurePromise = null; }
  } catch {}
}

async function resolveAccountIdentity(accessToken, prevId = '') {
  if (!accessToken) return;
  try {
    const res = await fetch(`${API}/about?fields=user(emailAddress,permissionId)`, {
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    if (!res.ok) return;
    const data = await res.json();
    const email = String(data?.user?.emailAddress || '').trim().toLowerCase();
    const id = email || String(data?.user?.permissionId || '').trim();
    if (!id) return;
    try {
      localStorage.setItem(ACCOUNT_ID_KEY, id);
      if (email) localStorage.setItem(ACCOUNT_EMAIL_KEY, email);
    } catch {}
    if (prevId && prevId !== id) {
      try {
        window.dispatchEvent(new CustomEvent('jarvis-drive-account-cleared', {
          detail: { prevId, newId: id }
        }));
      } catch {}
    }
  } catch {}
}

function saveToken(token, expiresIn, refreshToken = null, freshSignIn = false) {
  const expires = Number(expiresIn) || 3500;
  const prev = currentTokenObj();
  const prevAccountId = (() => { try { return localStorage.getItem(ACCOUNT_ID_KEY) || ''; } catch { return ''; } })();
  if (freshSignIn) clearAllDriveCaches();
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    access_token: String(token),
    // Never carry the previous account's refresh token into a new sign-in.
    refresh_token: refreshToken || (freshSignIn ? null : prev?.refresh_token) || null,
    expires_at: Date.now() + expires * 1000,
  }));
  localStorage.removeItem(SILENT_RETRY_KEY);
  if (freshSignIn) {
    const sub = jwtSubject(token);
    if (sub) {
      try { localStorage.setItem(ACCOUNT_ID_KEY, sub); } catch {}
      if (prevAccountId && prevAccountId !== sub) {
        try { window.dispatchEvent(new CustomEvent('jarvis-drive-account-cleared', { detail: { prevId: prevAccountId, newId: sub } })); } catch {}
      }
    } else {
      // Google access_tokens are opaque; resolve the actual Google user identity
      // via Drive.about so reconnecting the SAME account preserves tools, while
      // switching to a DIFFERENT account still clears them.
      resolveAccountIdentity(String(token), prevAccountId);
    }
    try { window.dispatchEvent(new Event('jarvis-drive-token')); } catch {}
  }
}

function currentRedirectUri(modeOverride = '') {
  if (!isApkRuntime()) {
    const p = location.pathname.replace(/index\.html$/, '');
    const norm = p.endsWith('/') ? p : (p + '/');
    return location.origin + norm;
  }
  // The built-in client is a Web OAuth client (no secret). Google only
  // accepts the registered HTTPS redirect for it; loopback/custom-scheme
  // redirects fail with redirect_uri_mismatch / invalid_request.
  const secret = localStorage.getItem(SECRET_KEY) || '';
  const mode = modeOverride || localStorage.getItem(REDIRECT_MODE_KEY) || 'web_relay';
  if (secret && mode === 'loopback') {
    return localStorage.getItem(LOOPBACK_URI_KEY) || WEB_RELAY_URI;
  }
  if (secret && mode === 'custom_scheme') return APK_SCHEME_URI;
  return WEB_RELAY_URI;
}

function redirectUri() {
  return currentRedirectUri();
}

function clearOAuthFlow({ keepVerifier = false } = {}) {
  try {
    localStorage.removeItem(STATE_KEY);
    localStorage.removeItem(FLOW_KEY);
    if (!keepVerifier) localStorage.removeItem(VERIFIER_KEY);
  } catch { /* ignore */ }
  try { sessionStorage.removeItem(STATE_KEY); } catch { /* ignore */ }
}

function b64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createPkcePair() {
  const rand = new Uint8Array(32);
  crypto.getRandomValues(rand);
  const verifier = b64Url(rand);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = b64Url(new Uint8Array(digest));
  return { verifier, challenge };
}

function bounceToApkIfNeeded(hash, search) {
  const rawHash = String(hash || '').replace(/^#/, '');
  const rawSearch = String(search || '').replace(/^\?/, '');
  const params = new URLSearchParams(rawHash || rawSearch);
  const st = params.get('state') || '';
  const hasError = params.get('error');
  const hasToken = rawHash.includes('access_token=') || rawSearch.includes('access_token=') || rawSearch.includes('code=');
  if (!isApkRuntime() && st.startsWith('apk_')) {
    const tail = (search || '') + (hash || '');
    const targetNew = `com.jarvis.assistant.android://oauth2redirect${tail}`;
    const targetOld = `com.jarvis.agent://oauth2redirect${tail}`;
    const intentNew = `intent://oauth2redirect${tail}#Intent;scheme=com.jarvis.assistant.android;package=com.jarvis.agent;S.browser_fallback_url=${encodeURIComponent(location.origin + location.pathname + tail)};end`;
    const intentOld = `intent://oauth2redirect${tail}#Intent;scheme=com.jarvis.agent;package=com.jarvis.agent;S.browser_fallback_url=${encodeURIComponent(location.origin + location.pathname + tail)};end`;
    const go = () => {
      // Prefer Android intent URLs (works better from Chrome). Try new scheme, then legacy.
      try { window.location.href = intentNew; } catch {}
      setTimeout(() => { try { window.location.href = targetNew; } catch {} }, 300);
      setTimeout(() => { try { window.location.href = intentOld; } catch {} }, 700);
      setTimeout(() => { try { window.location.href = targetOld; } catch {} }, 1100);
    };
    const render = () => {
      try {
        document.documentElement.classList.add('oauth-return');
        document.documentElement.style.background = '#000';
        document.body.style.background = '#000';
        document.body.style.margin = '0';
        const boot = document.getElementById('introHost'); if (boot) boot.remove();
        const auth = document.getElementById('authHost'); if (auth) auth.remove();
      } catch {}
      document.body.innerHTML = '';
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;inset:0;background:#000;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center;font-family:Arial,sans-serif;gap:10px;';
      box.innerHTML = `
        <div style="font-size:28px;font-weight:700;line-height:1.2;">${hasError ? 'Sign-in incomplete' : 'Sign in successful'}</div>
        <div style="font-size:16px;line-height:1.5;max-width:340px;">${hasError ? 'Return to JARVIS to continue' : 'Your JARVIS Drive storage connecting<br>Go back to app'}</div>
        <a id="jarvisBackToApp" href="${intentNew.replace(/"/g, '&quot;')}" style="margin-top:18px;padding:12px 18px;border:1px solid #fff;color:#fff;text-decoration:none;font-size:16px;border-radius:10px;">Go back to app</a>
        <div style="margin-top:8px;font-size:12px;opacity:.75;max-width:320px;">If app does not open automatically, tap “Go back to app”.</div>
      `;
      document.body.appendChild(box);
      box.querySelector('#jarvisBackToApp')?.addEventListener('click', (e) => {
        e.preventDefault();
        go();
      });
      // No loading UI; show success screen immediately, then try returning.
      setTimeout(go, 250);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
    else render();
    return true;
  }
  return false;
}

function parseOAuthParams(hashStr, searchStr) {
  if (bounceToApkIfNeeded(hashStr, searchStr)) return false;

  const hash = String(hashStr || '').replace(/^#/, '');
  const search = String(searchStr || '').replace(/^\?/, '');

  if (/(^|&)error=/.test(hash) || /(^|[?&])error=/.test(search)) {
    const p = new URLSearchParams(hash || search);
    const state = p.get('state') || '';
    clearOAuthFlow();
    setTimeout(() => {
      oauthListeners.forEach(fn => {
        try { fn({ ok: false, error: p.get('error') || 'access_denied', silent: /silent/i.test(state) }); } catch {}
      });
    }, 0);
    return true;
  }

  if (hash.includes('access_token=')) {
    const p = new URLSearchParams(hash);
    const token = p.get('access_token');
    const state = p.get('state') || '';
    const expected = localStorage.getItem(STATE_KEY) || sessionStorage.getItem(STATE_KEY) || '';
    if (!token || (expected && state !== expected)) return false;
    saveToken(token, p.get('expires_in'), null, true);
    clearOAuthFlow();
    try { history.replaceState(null, '', location.pathname + location.search); } catch {}
    return true;
  }
  return false;
}

const _oauthReturned = parseOAuthParams(location.hash, location.search);

// If the OAuth token was returned in URL hash (implicit flow), report it as a
// successful OAuth event so app UI can switch from sign-in panel to storage.
if (_oauthReturned && location.hash.includes('access_token=')) {
  setTimeout(() => {
    try { oauthListeners.forEach(fn => { try { fn({ ok: true }); } catch {} }); } catch {}
  }, 0);
}

async function exchangeAuthCode(code, redirectOverride = '') {
  const clientId = localStorage.getItem(CLIENT_KEY) || window.JARVIS_DRIVE_CLIENT_ID || '';
  const clientSecret = localStorage.getItem(SECRET_KEY) || '';
  const verifier = localStorage.getItem(VERIFIER_KEY) || '';
  const flow = readJson(FLOW_KEY, null);
  // Always exchange with the exact redirect_uri that started authorization.
  const redirect = redirectOverride
    || flow?.redirectUri
    || (isApkRuntime() ? currentRedirectUri() : redirectUri());
  if (!clientId || !verifier) throw new Error('Missing PKCE verifier or client ID.');
  const paramsObj = {
    client_id: clientId,
    code,
    code_verifier: verifier,
    grant_type: 'authorization_code',
    redirect_uri: redirect,
  };
  if (clientSecret) paramsObj.client_secret = clientSecret;
  const body = new URLSearchParams(paramsObj);
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Token exchange failed');
  }
  saveToken(data.access_token, data.expires_in, data.refresh_token, true);
  clearOAuthFlow();
  localStorage.removeItem(LOOPBACK_URI_KEY);
  return true;
}

async function refreshAccessTokenIfPossible() {
  const t = currentTokenObj();
  const clientId = localStorage.getItem(CLIENT_KEY) || window.JARVIS_DRIVE_CLIENT_ID || '';
  const clientSecret = localStorage.getItem(SECRET_KEY) || '';
  if (!t?.refresh_token || !clientId) return false;
  try {
    const paramsObj = {
      client_id: clientId,
      refresh_token: t.refresh_token,
      grant_type: 'refresh_token',
    };
    if (clientSecret) paramsObj.client_secret = clientSecret;
    const body = new URLSearchParams(paramsObj);
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await res.json();
    if (res.ok && data.access_token) {
      saveToken(data.access_token, data.expires_in, t.refresh_token);
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

/** Notify UI that the Google token expired instead of hijacking focus into Chrome. */
async function autoReconnect() {
  if (!currentTokenObj()?.access_token) return false;
  const now = Date.now();
  const last = Number(localStorage.getItem(SILENT_RETRY_KEY) || 0);
  if (now - last < 60_000) return false;
  localStorage.setItem(SILENT_RETRY_KEY, String(now));
  oauthListeners.forEach(fn => {
    try {
      fn({
        ok: false,
        expired: true,
        needsReconnect: true,
        error: 'Google Drive session expired. Tap Reconnect to refresh.',
      });
    } catch {}
  });
  return false;
}

// Handle deep-link return into Android APK (MainActivity.onNewIntent)
window.__jarvisOAuthCallback = async (callbackUrl) => {
  try {
    const u = new URL(callbackUrl);
    const hashParams = new URLSearchParams((u.hash || '').replace(/^#/, ''));
    const queryParams = u.searchParams;
    const err = hashParams.get('error') || queryParams.get('error');
    if (err) {
      const state = hashParams.get('state') || queryParams.get('state') || '';
      const silent = /silent/i.test(state);
      clearOAuthFlow();
      oauthListeners.forEach(fn => {
        try { fn({ ok: false, error: err, silent, needsReconnect: silent }); } catch {}
      });
      return;
    }
    const token = hashParams.get('access_token') || queryParams.get('access_token');
    if (token) {
      const state = hashParams.get('state') || queryParams.get('state') || '';
      const expected = localStorage.getItem(STATE_KEY) || sessionStorage.getItem(STATE_KEY) || '';
      if (expected && state !== expected) {
        clearOAuthFlow();
        oauthListeners.forEach(fn => { try { fn({ ok: false, error: 'OAuth state mismatch' }); } catch {} });
        return;
      }
      saveToken(token, hashParams.get('expires_in') || queryParams.get('expires_in'), null, true);
      clearOAuthFlow();
      localStorage.removeItem(LOOPBACK_URI_KEY);
      oauthListeners.forEach(fn => { try { fn({ ok: true }); } catch {} });
      return;
    }
    const code = queryParams.get('code');
    if (code) {
      const state = queryParams.get('state') || hashParams.get('state') || '';
      const expected = localStorage.getItem(STATE_KEY) || sessionStorage.getItem(STATE_KEY) || '';
      if (expected && state && state !== expected) {
        clearOAuthFlow();
        oauthListeners.forEach(fn => { try { fn({ ok: false, error: 'OAuth state mismatch' }); } catch {} });
        return;
      }
      await exchangeAuthCode(code);
      oauthListeners.forEach(fn => { try { fn({ ok: true }); } catch {} });
    }
  } catch (e) {
    clearOAuthFlow();
    oauthListeners.forEach(fn => { try { fn({ ok: false, error: e.message || 'OAuth callback error' }); } catch {} });
  }
};

// The native deep link can arrive before this module has loaded. Android also
// stores the URL in localStorage as a fallback; replay it once we are ready so
// the sign-in loader is always replaced by the folder-creation panel.
(function replayPendingOAuth() {
  let pending = '';
  try { pending = localStorage.getItem('jarvis_pending_oauth_url') || ''; } catch {}
  if (!pending) return;
  try { localStorage.removeItem('jarvis_pending_oauth_url'); } catch {}
  setTimeout(() => {
    try { window.__jarvisOAuthCallback(pending); } catch (e) { console.warn(e); }
  }, 300);
})();

// Also handle ?code= return in normal web browser
(async () => {
  try {
    const qp = new URLSearchParams(location.search);
    const code = qp.get('code');
    const st = qp.get('state') || '';
    if (code && !st.startsWith('apk_')) {
      await exchangeAuthCode(code);
      try { history.replaceState(null, '', location.pathname); } catch {}
      oauthListeners.forEach(fn => { try { fn({ ok: true }); } catch {} });
    }
  } catch {}
})();

async function authHeaders(extra = {}) {
  let token = currentToken();
  if (!token) {
    const refreshed = await refreshAccessTokenIfPossible();
    if (refreshed) token = currentToken();
  }
  if (!token) {
    await autoReconnect();
    throw new Error('Google Drive session expired. Reconnecting...');
  }
  return { Authorization: 'Bearer ' + token, ...extra };
}

async function fetchWithTimeout(url, opts = {}, ms = 20000) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch {} }, ms) : null;
  try {
    return await fetch(url, { ...opts, signal: ctrl ? ctrl.signal : opts.signal });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function apiFetch(url, opts = {}) {
  const run = async () => fetchWithTimeout(url, { ...opts, headers: await authHeaders(opts.headers || {}) }, 25000);
  let res = await run();
  if (res.status === 401) {
    const refreshed = await refreshAccessTokenIfPossible();
    if (refreshed) {
      res = await run();
    } else {
      await autoReconnect();
      if (currentToken()) res = await run();
    }
  }
  if (res.status === 401) {
    throw new Error('Google Drive session expired. Reconnecting securely...');
  }
  if ((res.status === 429 || res.status >= 500) && !(opts._retried)) {
    await new Promise(r => setTimeout(r, 700));
    res = await apiFetch(url, { ...opts, _retried: true });
    return res;
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.error?.message || ''; } catch { /* ignore */ }
    const msg = detail || `Drive error ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return res;
}


async function ensureFolder(name, parentId) {
  const key = (parentId || 'root') + ':' + String(name);
  if (dirCache.has(key)) return dirCache.get(key);
  if (folderInflight.has(key)) return folderInflight.get(key);
  const p = (async () => {
    const parent = parentId || 'root';
    const safeName = String(name).replace(/'/g, "\\'");
    const q = encodeURIComponent(`name='${safeName}' and mimeType='application/vnd.google-apps.folder' and trashed=false and '${parent}' in parents`);
    const list = async () => {
      const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name,createdTime)&spaces=drive&orderBy=createdTime&pageSize=10`);
      const data = await res.json();
      return (Array.isArray(data.files) ? data.files : []).filter(f => f && f.id);
    };
    let files = await list();
    // Reuse oldest existing folder to avoid duplicates.
    let id = files[0]?.id;
    if (!id) {
      try {
        const created = await apiFetch(`${API}/files?fields=id,name`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: String(name), mimeType: 'application/vnd.google-apps.folder', parents: [parent] }),
        });
        id = (await created.json()).id;
      } catch (err) {
        // If create failed because folder already exists / race / transient error,
        // re-list before giving up.
        files = await list().catch(() => []);
        id = files[0]?.id;
        if (!id) throw err;
      }
      // Re-check once to handle race-created duplicates; keep oldest.
      try {
        const files2 = await list();
        if (files2[0]?.id) id = files2[0].id;
      } catch {}
    }
    dirCache.set(key, id);
    try { listCache.delete('list:' + parent); persistListCache(); } catch {}
    return id;
  })().finally(() => { folderInflight.delete(key); });
  folderInflight.set(key, p);
  return p;
}

async function rootFolder() {
  if (folderCache) return folderCache;
  if (rootInflight) return rootInflight;
  rootInflight = (async () => {
    const id = await ensureFolder(FOLDER_NAME, 'root');
    folderCache = id;
    return id;
  })().finally(() => { rootInflight = null; });
  return rootInflight;
}

async function findFile(name, parentId) {
  const parent = parentId || await rootFolder();
  const q = encodeURIComponent(`name='${String(name).replace(/'/g, "\\'")}' and '${parent}' in parents and trashed=false`);
  const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name,size,modifiedTime,mimeType)&pageSize=5`);
  return (await res.json()).files?.[0] || null;
}

function multipartTextBody(metadata, text) {
  const boundary = 'jarvis_' + Math.random().toString(36).slice(2);
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    String(text ?? ''),
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return { body, contentType: 'multipart/related; boundary=' + boundary };
}

function multipartBinaryBlob(metadata, bytes, mimeType = 'application/octet-stream') {
  const boundary = 'jarvis_bin_' + Math.random().toString(36).slice(2);
  const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  return {
    body: new Blob([head, bytes, tail]),
    contentType: 'multipart/related; boundary=' + boundary,
  };
}

function classifyFileFolder(fileName, mimeType = '') {
  const ext = (String(fileName).split('.').pop() || '').toLowerCase();
  if (/^(glb|gltf|obj|fbx|stl|blend|dae|3ds|ply)$/.test(ext)) return 'Models/3D';
  if (/^(psd|ai|fig|sketch|xd)$/.test(ext)) return 'Models/2D';
  if (/^(png|jpg|jpeg|webp|gif|bmp|svg|heic)$/.test(ext) || mimeType.startsWith('image/')) return 'Media/Images';
  if (/^(mp3|wav|ogg|m4a|flac|aac)$/.test(ext) || mimeType.startsWith('audio/')) return 'Media/Audio';
  if (/^(mp4|mkv|mov|webm|avi)$/.test(ext) || mimeType.startsWith('video/')) return 'Media/Video';
  if (/^(js|ts|py|java|kt|html|css|json|xml|gradle|sh|c|cpp|rs|go|apk|zip|tar|gz)$/.test(ext)) return 'Projects';
  if (/^(pdf|doc|docx|txt|md|csv|xlsx|ppt|pptx|odt)$/.test(ext) || mimeType.includes('document') || mimeType.includes('pdf')) return 'Documents';
  return 'Downloads';
}

export const Drive = {
  configured() { return !!(localStorage.getItem(CLIENT_KEY) || window.JARVIS_DRIVE_CLIENT_ID); },
  clientId() { return localStorage.getItem(CLIENT_KEY) || window.JARVIS_DRIVE_CLIENT_ID || ''; },
  // Cloud backup so the Drive session survives an app update / local data wipe.
  exportToken() {
    const t = currentTokenObj();
    if (!t?.access_token) return null;
    return { access_token: String(t.access_token), refresh_token: t.refresh_token || null, expires_at: Number(t.expires_at) || 0 };
  },
  restoreToken(obj) {
    if (!obj?.access_token) return false;
    // Never overwrite a valid local token, and never restore an already-expired token without refresh_token.
    if (obj.expires_at && Date.now() > Number(obj.expires_at) - 15_000 && !obj.refresh_token) return false;
    const local = currentTokenObj();
    if (local?.access_token && (Number(local.expires_at) || 0) > Date.now() + 60000) return false;
    localStorage.setItem(TOKEN_KEY, JSON.stringify({
      access_token: String(obj.access_token),
      refresh_token: obj.refresh_token || null,
      expires_at: Number(obj.expires_at) || Date.now() + 3500 * 1000,
    }));
    localStorage.removeItem(SILENT_RETRY_KEY);
    if (!localStorage.getItem(ACCOUNT_ID_KEY)) {
      const sub = jwtSubject(obj.access_token);
      if (sub) { try { localStorage.setItem(ACCOUNT_ID_KEY, sub); } catch {} }
    }
    try { window.dispatchEvent(new Event('jarvis-drive-token')); } catch {}
    return true;
  },
  clientSecret() { return localStorage.getItem(SECRET_KEY) || ''; },
  redirectMode() { return localStorage.getItem(REDIRECT_MODE_KEY) || 'web_relay'; },
  setRedirectMode(m) {
    const valid = ['loopback', 'custom_scheme', 'web_relay'].includes(m) ? m : 'web_relay';
    localStorage.setItem(REDIRECT_MODE_KEY, valid);
  },
  consumedReturn() { return _oauthReturned; },
  redirectUri,
  isApkRuntime,

  onOAuthEvent(fn) {
    oauthListeners.add(fn);
    return () => oauthListeners.delete(fn);
  },

  setClientId(id, secret = undefined) {
    const clean = String(id || '').trim();
    if (!clean) {
      localStorage.removeItem(CLIENT_KEY);
      localStorage.removeItem(SECRET_KEY);
      localStorage.removeItem(TOKEN_KEY);
      folderCache = null; dirCache.clear(); listCache.clear(); clearPersistedCache(); this._structureReadyAt = 0; this._lastFolders = null;
      return { ok: true, cleared: true };
    }
    if (!/\.apps\.googleusercontent\.com$/i.test(clean)) {
      return { ok: false, error: 'Invalid OAuth Client ID (must end with .apps.googleusercontent.com).' };
    }
    localStorage.setItem(CLIENT_KEY, clean);
    if (secret !== undefined) {
      const sClean = String(secret || '').trim();
      if (sClean) localStorage.setItem(SECRET_KEY, sClean);
      else localStorage.removeItem(SECRET_KEY);
    }
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(VERIFIER_KEY);
    localStorage.removeItem(STATE_KEY);
    localStorage.removeItem(FLOW_KEY);
    folderCache = null; dirCache.clear(); listCache.clear(); clearPersistedCache(); this._structureReadyAt = 0; this._lastFolders = null;
    return { ok: true };
  },

  importClientJson(rawText) {
    try {
      const doc = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
      const cfg = doc?.installed || doc?.web;
      if (!cfg?.client_id || !/\.apps\.googleusercontent\.com$/i.test(cfg.client_id)) {
        return { ok: false, error: 'Invalid Google OAuth JSON (missing client_id).' };
      }
      this.setClientId(cfg.client_id, cfg.client_secret || '');
      if (doc?.installed) {
        this.setRedirectMode('loopback');
      } else if (doc?.web) {
        this.setRedirectMode('web_relay');
      }
      return {
        ok: true,
        clientId: cfg.client_id,
        projectId: cfg.project_id || '',
        kind: doc?.installed ? 'desktop' : 'web',
      };
    } catch {
      return { ok: false, error: 'Could not read client_secret JSON file.' };
    }
  },

  scanDownloadClientJson() {
    try {
      const nat = window.JarvisNative;
      if (!nat || typeof nat.listDir !== 'function' || typeof nat.readTextFile !== 'function') return null;
      const st = JSON.parse(nat.storageState());
      if (!st?.allFiles) return null;
      const dlPath = (st.root || '/storage/emulated/0') + '/Download';
      const dir = JSON.parse(nat.listDir(dlPath));
      if (!dir?.ok || !Array.isArray(dir.entries)) return null;
      const candidates = dir.entries
        .filter(e => !e.dir && /^client_secret.*\.json$/i.test(e.name))
        .sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      for (const f of candidates) {
        const res = JSON.parse(nat.readTextFile(f.path));
        if (res?.ok && res.text) {
          const imp = this.importClientJson(res.text);
          if (imp.ok) return { ...imp, fileName: f.name };
        }
      }
    } catch { /* ignore */ }
    return null;
  },

  // An access token stays "connected" even when near expiry: apiFetch renews
  // silently on the next call. Treating near-expiry as disconnected is what
  // logged the user out a few minutes after reopening the app.
  connected() {
    const t = currentTokenObj();
    return !!(t?.access_token || t?.refresh_token);
  },
  // Stable identity for the signed-in Google account (JWT `sub`). Used so a
  // reconnect to the SAME account keeps its installed tools, while a different
  // account cannot inherit them.
  accountId() {
    try {
      const saved = localStorage.getItem(ACCOUNT_ID_KEY);
      if (saved) return saved;
    } catch {}
    return jwtSubject(currentTokenObj()?.access_token);
  },
  classify(name, mimeType = '') { return classifyFileFolder(name, mimeType); },

  async trySilentConnect() {
    if (currentToken()) return true;
    return refreshAccessTokenIfPossible();
  },

  /** Opens real Google Sign-In. `silent` renews an expired session without interaction when possible. */
  async connect({ silent = false } = {}) {
    const clientId = this.clientId();
    if (!clientId) throw new Error('Google Drive is not configured.');
    if (currentToken()) {
      const payload = { ok: true, already: true, silent: !!silent };
      setTimeout(() => { try { oauthListeners.forEach(fn => { try { fn(payload); } catch {} }); } catch {} }, 0);
      return payload;
    }

    const apk = isApkRuntime();
    const prefix = silent ? (apk ? 'apk_silent_' : 'web_silent_') : (apk ? 'apk_' : 'web_');
    const state = prefix + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem(STATE_KEY, state);
    sessionStorage.setItem(STATE_KEY, state);
    localStorage.setItem(RETURN_KEY, String(Date.now()));

    const clientSecret = this.clientSecret();
    let mode = this.redirectMode();
    // A Web OAuth client (including the built-in client ID) has no secret and
    // cannot use the authorization-code exchange or loopback/custom-scheme
    // redirects. It must use the registered HTTPS page with the implicit token
    // flow. Ignore stale loopback settings from older builds in that case.
    if (!clientSecret || !apk) mode = 'web_relay';
    if (!apk) mode = 'web';

    let loopbackUri = '';
    const wantsCodeFlow = apk && !silent && !!clientSecret
      && (mode === 'loopback' || mode === 'custom_scheme');
    if (wantsCodeFlow && mode === 'loopback') {
      if (window.JarvisNative && typeof window.JarvisNative.startLoopbackOAuth === 'function') {
        try {
          const lb = JSON.parse(window.JarvisNative.startLoopbackOAuth());
          if (lb?.ok && lb.redirectUri) {
            loopbackUri = lb.redirectUri;
            localStorage.setItem(LOOPBACK_URI_KEY, loopbackUri);
          } else {
            mode = 'web_relay';
          }
        } catch { mode = 'web_relay'; }
      } else {
        mode = 'web_relay';
      }
    }
    const useCodeFlow = apk && !silent && !!clientSecret
      && (mode === 'loopback' || mode === 'custom_scheme');

    let redirect = WEB_RELAY_URI;
    if (!apk) {
      const p = location.pathname.replace(/index\.html$/, '');
      const norm = p.endsWith('/') ? p : (p + '/');
      redirect = location.origin + norm;
    } else if (useCodeFlow && mode === 'loopback' && loopbackUri) {
      redirect = loopbackUri;
    } else if (useCodeFlow && mode === 'custom_scheme') {
      redirect = APK_SCHEME_URI;
    } else {
      mode = 'web_relay';
      redirect = WEB_RELAY_URI;
    }
    // Persist the exact redirect URI used for this authorization so the token
    // exchange / deep-link callback always sends the same value to Google.
    localStorage.setItem(FLOW_KEY, JSON.stringify({
      redirectUri: redirect,
      mode,
      codeFlow: useCodeFlow,
      silent: !!silent,
      at: Date.now(),
    }));

    const savedEmail = (() => { try { return localStorage.getItem(ACCOUNT_EMAIL_KEY) || ''; } catch { return ''; } })();
    const paramsObj = {
      client_id: clientId,
      redirect_uri: redirect,
      scope: SCOPE,
      include_granted_scopes: 'true',
      prompt: silent ? 'none' : (savedEmail ? 'consent' : 'select_account consent'),
      state,
    };
    if (savedEmail) paramsObj.login_hint = savedEmail;

    if (useCodeFlow) {
      const pkce = await createPkcePair();
      localStorage.setItem(VERIFIER_KEY, pkce.verifier);
      paramsObj.response_type = 'code';
      paramsObj.code_challenge = pkce.challenge;
      paramsObj.code_challenge_method = 'S256';
      paramsObj.access_type = 'offline';
    } else {
      localStorage.removeItem(VERIFIER_KEY);
      paramsObj.response_type = 'token';
    }

    const url = AUTH + '?' + new URLSearchParams(paramsObj).toString();

    // APK: open real browser, then loopback or relay returns via com.jarvis.agent:// deep link.
    if (apk && window.JarvisNative && typeof window.JarvisNative.openExternal === 'function') {
      const opened = window.JarvisNative.openExternal(url);
      if (!opened) throw new Error('Could not open browser for Google sign-in.');
      return 'external';
    }
    window.location.href = url;
    return true;
  },

  disconnect() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ACCOUNT_ID_KEY);
    localStorage.removeItem(ACCOUNT_EMAIL_KEY);
    localStorage.removeItem(VERIFIER_KEY);
    localStorage.removeItem(STATE_KEY);
    localStorage.removeItem(FLOW_KEY);
    localStorage.removeItem(LOOPBACK_URI_KEY);
    localStorage.removeItem(SILENT_RETRY_KEY);
    folderCache = null; dirCache.clear(); listCache.clear(); clearPersistedCache(); this._structureReadyAt = 0; this._lastFolders = null;
    // Tools live in Drive: with explicit disconnect, clear in-session Drive tools.
    try { window.dispatchEvent(new CustomEvent('jarvis-drive-account-cleared', { detail: { disconnected: true } })); } catch {}
  },

  async list(folderId, { force = false } = {}) {
    const parent = folderId || await rootFolder();
    const key = 'list:' + parent;
    const cached = listCache.get(key);
    // Non-forced reads mean "show what we already know" — the instant first
    // paint after a cold open or after unlocking. A short TTL here made files
    // vanish if the user waited a minute in Home before opening Storage. Every
    // real refresh (pull-to-refresh, folder change, sync) passes force:true,
    // so a long TTL only prevents pointless 401/network work, never staleness.
    const CACHED_READ_TTL = 24 * 60 * 60 * 1000;
    if (!force && cached && (Date.now() - cached.at) < CACHED_READ_TTL) return cached.items;
    const q = encodeURIComponent(`'${parent}' in parents and trashed=false`);
    const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name,size,modifiedTime,createdTime,mimeType,parents)&orderBy=folder,name&pageSize=200`);
    const data = await res.json();
    const raw = (data.files || []).map(f => ({
      id: f.id,
      name: f.name,
      dir: f.mimeType === 'application/vnd.google-apps.folder',
      size: Number(f.size) || 0,
      updatedAt: f.modifiedTime ? Date.parse(f.modifiedTime) : 0,
      createdAt: f.createdTime ? Date.parse(f.createdTime) : 0,
      mimeType: f.mimeType,
      parents: f.parents || [],
    }));
    // Keep the OLDEST duplicate folder — the same one ensureFolder() reuses.
    // Earlier versions could keep a newer empty duplicate, so files looked missing.
    const seen = new Set();
    const keep = new Set();
    for (const f of [...raw].filter(x => x.dir).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))) {
      const k = f.name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      keep.add(f.id);
    }
    const items = raw.filter(f => !f.dir || keep.has(f.id));
    listCache.set(key, { at: Date.now(), items });
    persistListCache();
    return items;
  },

  async search(query) {
    const safe = String(query || '').replace(/'/g, "\\'").trim();
    if (!safe) return [];
    const q = encodeURIComponent(`name contains '${safe}' and trashed=false`);
    const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name,size,modifiedTime,mimeType)&orderBy=folder,name&pageSize=60`);
    const data = await res.json();
    return (data.files || []).map(f => ({
      id: f.id,
      name: f.name,
      dir: f.mimeType === 'application/vnd.google-apps.folder',
      size: Number(f.size) || 0,
      updatedAt: f.modifiedTime ? Date.parse(f.modifiedTime) : 0,
      mimeType: f.mimeType,
    }));
  },

  _structurePromise: null,
  _structureReadyAt: 0,
  async ensureStructure({ onProgress, force = false } = {}) {
    // Fast path: reuse persisted/cached structure. This avoids re-creating folders
    // on every STORAGE open (important for new accounts and slow networks).
    try {
      if (!this._lastFolders || !this._structureReadyAt) {
        const cached = JSON.parse(localStorage.getItem(STRUCT_CACHE_KEY) || 'null');
        if (cached?.root && cached?.folders && typeof cached.folders === 'object') {
          folderCache = folderCache || cached.root;
          this._lastFolders = cached.folders;
          this._structureReadyAt = Number(cached.at) || Date.now();
        }
      }
    } catch {}
    const now = Date.now();
    if (!force && this._structureReadyAt && (now - this._structureReadyAt) < 10 * 60 * 1000 && folderCache) {
      return { root: folderCache, folders: this._lastFolders || {} };
    }
    if (this._structurePromise) return this._structurePromise;
    this._structurePromise = (async () => {
      const root = await rootFolder();
      const out = { ...(this._lastFolders || {}) };
      const top = [...new Set(JARVIS_FOLDERS.map(n => n.split('/')[0]))];
      const nested = JARVIS_FOLDERS.filter(n => n.includes('/'));
      let done = 0;
      const total = top.length + nested.length;
      const step = (name) => { done++; try { onProgress?.({ done, total, name }); } catch {} };

      // Sequential creation is slower than parallel but much safer for a brand-new
      // account: it avoids duplicate-folder races and Drive rate-limit bursts.
      for (const name of top) {
        out[name] = await ensureFolder(name, root);
        step(name);
      }
      for (const name of nested) {
        const [a, b] = name.split('/');
        const parent = out[a] || await ensureFolder(a, root);
        out[a] = parent;
        out[name] = await ensureFolder(b, parent);
        step(name);
      }
      this._structureReadyAt = Date.now();
      this._lastFolders = out;
      persistStruct(root, out, this._structureReadyAt);
      return { root, folders: out };
    })().finally(() => { this._structurePromise = null; });
    return this._structurePromise;
  },

  /** Organize any loose existing files in Drive root into JARVIS STORAGE subfolders. */
  async organizeExisting() {
    const { folders } = await this.ensureStructure();
    const q = encodeURIComponent(`'root' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'`);
    const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name,mimeType,parents)&pageSize=100`);
    const data = await res.json();
    const files = data.files || [];
    let moved = 0;
    for (const f of files) {
      const targetName = classifyFileFolder(f.name, f.mimeType);
      const targetId = folders[targetName];
      if (!targetId) continue;
      try {
        await apiFetch(`${API}/files/${encodeURIComponent(f.id)}?addParents=${encodeURIComponent(targetId)}&removeParents=root&fields=id`, {
          method: 'PATCH',
        });
        moved++;
      } catch { /* skip protected/shared files */ }
    }
    return { scanned: files.length, moved };
  },

  async createFolder(name, parentId) {
    const parent = parentId || await rootFolder();
    const res = await apiFetch(`${API}/files?fields=id,name,mimeType`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: String(name), mimeType: 'application/vnd.google-apps.folder', parents: [parent] }),
    });
    try { listCache.delete('list:' + parent); persistListCache(); } catch {}
    try { dirCache.delete(parent + ':' + String(name)); } catch {}
    return res.json();
  },

  async ensurePath(parentId, path) {
    let parent = parentId || await rootFolder();
    for (const part of String(path || '').split('/').filter(Boolean)) {
      parent = await ensureFolder(part, parent);
    }
    return parent;
  },

  async ensureSubfolder(path) {
    return this.ensurePath(await rootFolder(), path);
  },

  async upload(name, text, parentId) {
    const folder = parentId || await rootFolder();
    const existing = await findFile(name, folder);
    const { body, contentType } = multipartTextBody(
      existing ? { name: String(name) } : { name: String(name), parents: [folder] },
      text
    );
    const url = existing
      ? `${UPLOAD}/files/${existing.id}?uploadType=multipart&fields=id,name,size,modifiedTime`
      : `${UPLOAD}/files?uploadType=multipart&fields=id,name,size,modifiedTime`;
    const res = await apiFetch(url, {
      method: existing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': contentType },
      body,
    });
    listCache.delete('list:' + folder); persistListCache();
    return res.json();
  },

  async uploadBinary(name, uint8Bytes, mimeType = 'application/octet-stream', parentId = null) {
    const folder = parentId || await rootFolder();
    const existing = await findFile(name, folder);
    const { body, contentType } = multipartBinaryBlob(
      existing ? { name: String(name) } : { name: String(name), parents: [folder] },
      uint8Bytes,
      mimeType
    );
    const url = existing
      ? `${UPLOAD}/files/${existing.id}?uploadType=multipart&fields=id,name,size,modifiedTime`
      : `${UPLOAD}/files?uploadType=multipart&fields=id,name,size,modifiedTime`;
    const res = await apiFetch(url, {
      method: existing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': contentType },
      body,
    });
    listCache.delete('list:' + folder); persistListCache();
    return res.json();
  },

  async download(id) {
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    return res.text();
  },

  async downloadBytes(id) {
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  },

  async remove(id) {
    await apiFetch(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    // Drop folder resolution cache entries too so deleted folders never ghost
    // or get reused by ensureFolder() / Tools lookup.
    for (const [k, v] of [...dirCache.entries()]) {
      if (v === id || k.startsWith(String(id) + ':')) dirCache.delete(k);
    }
    if (folderCache === id) {
      folderCache = null;
      this._structureReadyAt = 0;
      this._lastFolders = null;
      clearPersistedCache();
    } else if (this._lastFolders) {
      let touched = false;
      for (const [k, v] of Object.entries(this._lastFolders)) {
        if (v === id) { delete this._lastFolders[k]; touched = true; }
      }
      if (touched) persistStruct(folderCache, this._lastFolders, this._structureReadyAt);
    }
    listCache.clear(); persistListCache();
    return true;
  },

  async deleteFile(id) { return this.remove(id); },

  async renameFile(id, name) {
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}?fields=id,name`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: String(name || '').trim() }),
    });
    listCache.clear(); persistListCache();
    return res.json();
  },

  async moveFile(id, newParentId, oldParentId='') {
    const q = `addParents=${encodeURIComponent(newParentId)}${oldParentId ? `&removeParents=${encodeURIComponent(oldParentId)}` : ''}&fields=id,name,parents`;
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}?${q}`, { method: 'PATCH' });
    listCache.clear(); persistListCache();
    return res.json();
  },

  async copyFile(id, name, parentId=null) {
    const body = { name: String(name || 'Copy') };
    if (parentId) body.parents = [parentId];
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}/copy?fields=id,name,mimeType,parents`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    listCache.clear(); persistListCache();
    return res.json();
  },

  async getFile(id) {
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}?fields=id,name,size,modifiedTime,createdTime,mimeType,parents,webViewLink,trashed`);
    return res.json();
  },

  async readText(id) {
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    return await res.text();
  },

  async info() {
    const res = await apiFetch(`${API}/about?fields=user(displayName,emailAddress),storageQuota(limit,usage,usageInDrive)`);
    return res.json();
  },

  invalidateList(folderId=null) {
    if (folderId) listCache.delete('list:' + folderId);
    else listCache.clear();
    persistListCache();
  },
};

// Restore the folder map from the previous session so a fresh app open does
// not have to re-create / re-check every Drive folder before showing files.
(function hydrateStruct() {
  try {
    const s = JSON.parse(localStorage.getItem(STRUCT_CACHE_KEY) || 'null');
    if (!s?.root || !s?.folders) return;
    folderCache = s.root;
    Drive._lastFolders = s.folders;
    Drive._structureReadyAt = Number(s.at) || 0;
  } catch { /* ignore */ }
})();
