/**
 * Google Drive storage for JARVIS STORAGE.
 *
 * Uses Google Identity Services (GIS) with the narrow "drive.file" scope: the
 * app can only see files it created itself, never the rest of the user's
 * Drive. A Google OAuth *Web* client ID is required (entered once on the
 * Storage screen); Google does not allow an app to ship someone else's client
 * secret, so the app owner creates the client ID in Google Cloud Console and
 * adds the app's origin as an authorised JavaScript origin.
 */

const CLIENT_KEY = 'jarvis_gdrive_client_id';
const TOKEN_KEY = 'jarvis_gdrive_token';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'JARVIS STORAGE';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

let tokenClient = null;
let tokenPromise = null;
let folderCache = null;

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback; } catch { return fallback; }
}

function currentToken() {
  const t = readJson(TOKEN_KEY, null);
  if (!t?.access_token) return null;
  if (t.expires_at && Date.now() > t.expires_at - 60_000) return null;
  return t.access_token;
}

function saveToken(res) {
  const expires = Number(res.expires_in) || 3500;
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    access_token: res.access_token,
    expires_at: Date.now() + expires * 1000,
  }));
}

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.getElementById('gis-client');
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('Google sign-in failed to load')));
      return;
    }
    const s = document.createElement('script');
    s.id = 'gis-client';
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Google sign-in failed to load'));
    document.head.appendChild(s);
  });
}

async function authHeaders(extra = {}) {
  const token = currentToken();
  if (!token) throw new Error('Google Drive is not connected');
  return { Authorization: 'Bearer ' + token, ...extra };
}

async function apiFetch(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: await authHeaders(opts.headers || {}) });
  if (res.status === 401) {
    localStorage.removeItem(TOKEN_KEY);
    throw new Error('Google Drive session expired. Reconnect it.');
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.error?.message || ''; } catch { /* ignore */ }
    throw new Error(detail || `Drive error ${res.status}`);
  }
  return res;
}

async function findFolder() {
  if (folderCache) return folderCache;
  const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false and 'root' in parents`);
  const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name)&spaces=drive`);
  const data = await res.json();
  let id = data.files?.[0]?.id;
  if (!id) {
    const created = await apiFetch(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', parents: ['root'] }),
    });
    id = (await created.json()).id;
  }
  folderCache = id;
  return id;
}

async function findFile(name) {
  const folder = await findFolder();
  const q = encodeURIComponent(`name='${String(name).replace(/'/g, "\\'")}' and '${folder}' in parents and trashed=false`);
  const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name,size,modifiedTime,mimeType)`);
  return (await res.json()).files?.[0] || null;
}

function multipartBody(metadata, text) {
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

export const Drive = {
  configured() { return !!localStorage.getItem(CLIENT_KEY); },
  clientId() { return localStorage.getItem(CLIENT_KEY) || ''; },

  setClientId(id) {
    const clean = String(id || '').trim();
    if (!clean) {
      localStorage.removeItem(CLIENT_KEY);
      localStorage.removeItem(TOKEN_KEY);
      folderCache = null;
      return { ok: true, cleared: true };
    }
    if (!/\.apps\.googleusercontent\.com$/i.test(clean)) {
      return { ok: false, error: 'That does not look like a Google OAuth client ID.' };
    }
    localStorage.setItem(CLIENT_KEY, clean);
    localStorage.removeItem(TOKEN_KEY);
    folderCache = null;
    return { ok: true };
  },

  connected() { return !!currentToken(); },

  async connect() {
    if (!this.configured()) throw new Error('Add a Google OAuth client ID first');
    if (currentToken()) return true;
    if (tokenPromise) return tokenPromise;
    tokenPromise = (async () => {
      await loadGis();
      const clientId = this.clientId();
      tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        callback: () => {},
        error_callback: (err) => {
          if (err?.type === 'popup_closed') return;
          console.warn('Google auth error', err);
        },
      });
      return new Promise((resolve, reject) => {
        tokenClient.callback = (res) => {
          if (res?.error) return reject(new Error(res.error_description || res.error));
          if (!res?.access_token) return reject(new Error('Google did not return a token'));
          saveToken(res);
          resolve(true);
        };
        try {
          tokenClient.requestAccessToken({ prompt: '' });
        } catch (e) {
          reject(e);
        }
      });
    })();
    try {
      return await tokenPromise;
    } finally {
      tokenPromise = null;
    }
  },

  disconnect() {
    localStorage.removeItem(TOKEN_KEY);
    folderCache = null;
  },

  async list() {
    const folder = await findFolder();
    const q = encodeURIComponent(`'${folder}' in parents and trashed=false`);
    const res = await apiFetch(`${API}/files?q=${q}&fields=files(id,name,size,modifiedTime,mimeType)&orderBy=folder,name&pageSize=200`);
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

  async upload(name, text) {
    const folder = await findFolder();
    const existing = await findFile(name);
    const { body, contentType } = multipartBody(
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
    return res.json();
  },

  async download(id) {
    const res = await apiFetch(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    return res.text();
  },

  async remove(id) {
    await apiFetch(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return true;
  },
};
