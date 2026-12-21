/**
 * JARVIS Public Tool Server Client & Tool Store UI.
 * - TOOLS: public catalog from GitHub (no app update needed)
 * - DOWNLOADED: tools actually saved in Google Drive
 * - SKILLS: skills available from installed tools (on-demand use)
 */
import { Store } from './store.js?v=2026-12-21-23';
import { Drive } from './drive.js?v=2026-12-21-23';

const DEFAULT_REPO = 'mdshagor36779-star/jarvis-tools-server';
const CACHE_KEY = 'jarvis_tool_server_cache_v2';
const INSTALLED_KEY = 'jarvis_tool_server_installed_v2';
const INSTALLED_OWNER_KEY = 'jarvis_tool_installed_owner';
const LEGACY_CACHE = 'jarvis_tool_server_cache_v1';
const LEGACY_INSTALLED = 'jarvis_tool_server_installed_v1';
const STORAGE_MODE_KEY = 'jarvis_storage_mode';
const LOCAL_TOOLS_CACHE = 'jarvis-local-tools-v1';

function storageMode() { return localStorage.getItem(STORAGE_MODE_KEY) || ''; }
function localToolUrl(id, name) {
  return 'https://jarvis.local/tools/' + encodeURIComponent(id) + '/' + encodeURIComponent(String(name).replace(/^\/+/, ''));
}
async function localToolWrite(id, name, text) {
  const cache = await caches.open(LOCAL_TOOLS_CACHE);
  await cache.put(localToolUrl(id, name), new Response(String(text ?? ''), { headers: { 'Content-Type': 'text/plain;charset=utf-8' } }));
}
async function localToolRead(id, name) {
  try {
    const cache = await caches.open(LOCAL_TOOLS_CACHE);
    const res = await cache.match(localToolUrl(id, name));
    return res ? await res.text() : null;
  } catch { return null; }
}
async function localToolList(id) {
  try {
    const cache = await caches.open(LOCAL_TOOLS_CACHE);
    const prefix = localToolUrl(id, '');
    const out = [];
    for (const req of await cache.keys()) {
      if (req.url.startsWith(prefix)) out.push(decodeURIComponent(req.url.slice(prefix.length)));
    }
    return out;
  } catch { return []; }
}
async function localToolRemove(id) {
  try {
    const cache = await caches.open(LOCAL_TOOLS_CACHE);
    const prefix = localToolUrl(id, '');
    for (const req of await cache.keys()) if (req.url.startsWith(prefix)) await cache.delete(req);
  } catch {}
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
function uint8ToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function deleteDriveTree(folderId) {
  if (!folderId) return;
  const items = await Drive.list(folderId, { force: true }).catch(() => []);
  for (const f of (items || [])) {
    if (!f?.id) continue;
    if (f.dir) await deleteDriveTree(f.id);
    else { try { await Drive.deleteFile(f.id); } catch {} }
  }
  try { await Drive.deleteFile(folderId); } catch {}
}

function readJson(k, fallback) { try { return JSON.parse(localStorage.getItem(k) || 'null') ?? fallback; } catch { return fallback; } }
function nowIso() { return new Date().toISOString(); }

function normalizeTool(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!id) return null;
  const files = Array.isArray(raw.files) ? raw.files.filter(f => f && (f.path || f.rawUrl || f.releaseAssetUrl)) : [];
  const skills = Array.isArray(raw.skills) ? raw.skills.map(s => {
    if (typeof s === 'string') return { name: s, description: '' };
    return { name: String(s?.name || '').trim(), description: String(s?.description || '').trim() };
  }).filter(s => s.name) : [];
  return {
    id,
    name: String(raw.name || id).trim(),
    version: String(raw.version || '1.0.0').trim(),
    description: String(raw.description || '').trim(),
    logo: String(raw.logo || '').trim(),
    sizeBytes: Number(raw.sizeBytes) || files.reduce((a, f) => a + (Number(f.sizeBytes) || 0), 0),
    storageTarget: String(raw.storageTarget || 'google_drive'),
    entry: String(raw.entry || '').trim(),
    files,
    aiDeclaration: raw.aiDeclaration && typeof raw.aiDeclaration === 'object' ? raw.aiDeclaration : null,
    skills,
    skillIndex: raw.skillIndex || null,
    category: String(raw.category || '').trim(),
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    install: raw.install || {},
    publishedAt: raw.publishedAt || null,
    updatedAt: raw.updatedAt || null,
    source: raw.source || null,
  };
}

function normalizeRegistry(data) {
  const tools = Array.isArray(data?.tools) ? data.tools.map(normalizeTool).filter(Boolean) : [];
  return {
    server: String(data?.server || 'JARVIS PUBLIC TOOL SERVER'),
    owner: String(data?.owner || ''),
    repo: String(data?.repo || DEFAULT_REPO),
    visibility: String(data?.visibility || 'public'),
    storageTarget: String(data?.storageTarget || 'google_drive'),
    storageFolder: String(data?.storageFolder || 'JARVIS STORAGE/Tools'),
    version: String(data?.version || '1.0.0'),
    updatedAt: data?.updatedAt || nowIso(),
    tools,
  };
}

const state = {
  slot: 'tools',
  loading: false,
  error: '',
  statusNote: '',
  registry: readJson(CACHE_KEY, readJson(LEGACY_CACHE, null)),
  installed: (() => {
    // Keep installs when reconnecting the SAME Google account. A DIFFERENT
    // account must not inherit them (checked again by verifyInstalled).
    const owner = Drive.accountId?.() || '';
    const savedOwner = localStorage.getItem(INSTALLED_OWNER_KEY);
    if (owner && savedOwner !== null && savedOwner !== owner) {
      try { localStorage.removeItem(INSTALLED_KEY); } catch {}
      return {};
    }
    return migrateInstalled(readJson(INSTALLED_KEY, readJson(LEGACY_INSTALLED, {})));
  })(),
  showConfig: false,
  activeDownloadId: null,
  removingId: null,
  progress: null, // {id,name,pct,text}
  failed: {}, // toolId -> short error (NOT an installed record)
  _notify: null, // set by bind() so progress can repaint live
  _lastNotify: 0,
};

function etaLabel(bytes) {
  // Rough on-device estimate: ~1 MB/s download + a few seconds to save in Drive.
  const mb = (Number(bytes) || 0) / (1024 * 1024);
  const sec = Math.max(3, Math.ceil(mb) + 3);
  return `~${sec}s`;
}

function migrateInstalled(map) {
  const out = (map && typeof map === 'object') ? { ...map } : {};
  // migrate old fast-game-tool record to game-build-skill naming but keep as incomplete unless real files were verified
  if (out['fast-game-tool'] && !out['game-build-skill']) {
    const old = out['fast-game-tool'];
    out['game-build-skill'] = {
      ...old,
      id: 'game-build-skill',
      name: old.name === 'FAST GAME TOOL' ? 'Game Build Skill' : old.name,
      migratedFrom: 'fast-game-tool',
      // Never carry an old "installed" flag over: the legacy build saved files
      // in the wrong Drive folder, so it must be installed again for real.
      status: 'needs_reinstall',
      error: 'Reinstall required to place skill files in the correct tool folder.',
      skills: Array.isArray(old.skills) ? old.skills : [],
    };
  }
  // drop old key to avoid duplicate card
  if (out['fast-game-tool']) delete out['fast-game-tool'];
  return out;
}

function persistRegistry() { try { localStorage.setItem(CACHE_KEY, JSON.stringify(state.registry)); } catch {} }
function persistInstalled() {
  try {
    localStorage.setItem(INSTALLED_KEY, JSON.stringify(state.installed));
    localStorage.setItem(INSTALLED_OWNER_KEY, Drive.accountId?.() || '');
  } catch {}
}

function getCfg() {
  const s = Store.getSettings();
  return { repo: (s.ghToolRepo || DEFAULT_REPO).trim() || DEFAULT_REPO, token: (s.ghToolToken || '').trim() };
}

function githubHeaders(token, extra = {}) {
  const h = { 'Accept': 'application/vnd.github+json', ...extra };
  if (token) h['Authorization'] = `Bearer ${token}`;
  return h;
}
function rawUrl(repo, path) { return `https://raw.githubusercontent.com/${repo}/main/${String(path || '').replace(/^\/+/, '')}`; }
function sameGitHubRepoHost(url, repo) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const repoOwner = String(repo || '').split('/')[0].toLowerCase();
    if (host === 'github.com' || host === 'api.github.com' || host === 'raw.githubusercontent.com' || host === 'objects.githubusercontent.com') return true;
    if (host.endsWith('.githubusercontent.com') && repoOwner && u.pathname.toLowerCase().includes(`/${repoOwner}/`)) return true;
    return false;
  } catch { return false; }
}

async function fetchJson(url, { token = '', timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(url, { headers: githubHeaders(token), signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${txt ? `: ${txt.slice(0, 140)}` : ''}`);
    }
    return await res.json();
  } finally { clearTimeout(tm); }
}

async function fetchBufferWithFallback(file, repo, token, onProgress) {
  const sources = [];
  const name = String(file.name || '').trim();
  // Prefer the explicit rawUrl from the catalog. If absent, build it from repo +
  // the FILENAME only (never from file.path, which already contains tools/<id>/
  // and would produce a doubled/broken path -> "file not found").
  const built = name ? rawUrl(repo, name) : '';
  const seen = new Set();
  const add = (url, kind, useToken) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    sources.push({ url, kind, useToken: !!useToken });
  };
  if (file.rawUrl) add(file.rawUrl, 'raw', false);
  add(built, 'raw', false);
  if (file.releaseAssetUrl) add(file.releaseAssetUrl, 'release', sameGitHubRepoHost(file.releaseAssetUrl, repo));
  if (file.downloadUrl) add(file.downloadUrl, 'api', sameGitHubRepoHost(file.downloadUrl, repo));

  let lastErr = null;
  for (const src of sources) {
    try {
      const headers = {};
      if (src.useToken && token) headers['Authorization'] = `Bearer ${token}`;
      if (src.kind === 'api') headers['Accept'] = 'application/octet-stream';
      const res = await fetch(src.url, { headers, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length') || file.sizeBytes || 0) || 0;
      if (!res.body || !res.body.getReader) {
        const buf = await res.arrayBuffer();
        onProgress?.(buf.byteLength, total || buf.byteLength);
        return { bytes: new Uint8Array(buf), mimeType: file.mimeType || res.headers.get('content-type') || 'application/octet-stream', source: src.kind };
      }
      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) { chunks.push(value); received += value.byteLength; onProgress?.(received, total); }
      }
      const out = new Uint8Array(received);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.byteLength; }
      if (!out.byteLength) throw new Error('empty file');
      return { bytes: out, mimeType: file.mimeType || res.headers.get('content-type') || 'application/octet-stream', source: src.kind };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Download failed');
}

function toolStoreReady() {
  const mode = storageMode();
  if (!mode) return false;
  if (mode === 'mobile') return true;
  return Drive.connected();
}

function getInstalledList() {
  // Tools belong to the chosen storage. Drive mode without a Drive connection
  // shows nothing — never stale records from a previous account/session.
  const mode = storageMode();
  if (!toolStoreReady()) return [];
  return Object.values(state.installed || {})
    .filter(t => t && t.status === 'installed' && (t.storageMode || 'drive') === mode)
    .filter(t => mode === 'mobile' || !!t.driveFolderId)
    .sort((a, b) => String(b.installedAt || '').localeCompare(String(a.installedAt || '')));
}

// Called when the Drive identity changes: a new account or an explicit sign-out
// clears Drive-backed installed tools without deleting Mobile Storage tools or
// wiping tools during a same-account token refresh.
function clearInstalledForAccountChange(ev) {
  const detail = ev?.detail || {};
  const owner = detail.newId || Drive.accountId?.() || '';
  const savedOwner = detail.prevId || localStorage.getItem(INSTALLED_OWNER_KEY) || '';
  const isSwitch = !!(detail.prevId && detail.newId && detail.prevId !== detail.newId)
    || !!(owner && savedOwner && owner !== savedOwner);
  if (!detail.disconnected && !isSwitch) {
    if (owner) { try { localStorage.setItem(INSTALLED_OWNER_KEY, owner); } catch {} }
    return;
  }
  const next = {};
  for (const [id, rec] of Object.entries(state.installed || {})) {
    if (rec && rec.storageMode === 'mobile') next[id] = rec;
  }
  state.installed = next;
  state.failed = {};
  state.progress = null;
  state.activeDownloadId = null;
  state.statusNote = '';
  state.error = '';
  persistInstalled();
  try { localStorage.setItem(INSTALLED_OWNER_KEY, owner); } catch {}
  try { localStorage.removeItem('jarvis_gdrive_struct_cache_v1'); } catch {}
}
try {
  window.addEventListener('jarvis-drive-account-cleared', clearInstalledForAccountChange);
} catch {}
function getInstalledSkills() {
  const out = [];
  for (const t of getInstalledList()) {
    if (t.status !== 'installed') continue;
    const skills = Array.isArray(t.skills) ? t.skills : [];
    for (const s of skills) out.push({ toolId: t.id, toolName: t.name, name: s.name || s, description: s.description || `Skill from ${t.name}` });
  }
  return out;
}

function buildSkillPromptBlock() {
  const installed = getInstalledList().filter(t => t.status === 'installed');
  if (!installed.length) return '';
  const lines = [];
  for (const t of installed) {
    const skills = (Array.isArray(t.skills) ? t.skills : []).slice(0, 120);
    const names = skills.map(s => (typeof s === 'string' ? s : s.name)).filter(Boolean);
    lines.push(`- ${t.name} (id:${t.id}, v${t.version || '1.0.0'}, ${names.length} skills) toolCall:${t.aiDeclaration?.name || t.id} storage:${t.driveFolderPath || `JARVIS STORAGE/Tools/${t.id}`}`);
    if (names.length) lines.push(`  skills: ${names.slice(0, 40).join(', ')}${names.length > 40 ? ` ...(+${names.length - 40})` : ''}`);
  }
  return [
    'INSTALLED JARVIS TOOL PACKS (available now; no app update needed):',
    ...lines,
    'To use one: call its tool declaration (for example game_build_skill) with the user request, OR call read_tool_skill with tool_id and file (manifest.json, skill-index.json, router-skill.md, or a skill name/path). The tool returns the actual SKILL.md instructions — apply them to the user request. Use list_installed_tools when unsure what is installed. Never claim a skill is unavailable if its tool is listed above.',
  ].join('\n');
}

export const ToolServer = {
  getState() { return state; },
  getInstalled() {
    if (!toolStoreReady()) return {};
    const mode = storageMode();
    const out = {};
    for (const [id, rec] of Object.entries(state.installed || {})) {
      if (rec && rec.status === 'installed' && (rec.storageMode || 'drive') === mode
        && (mode === 'mobile' || !!rec.driveFolderId)) out[id] = rec;
    }
    return out;
  },
  storageMode,
  readLocalFile: localToolRead,
  getInstalledSkills,
  buildSkillPromptBlock,

  async syncRegistry() {
    const { repo, token } = getCfg();
    state.loading = true; state.error = ''; state.statusNote = '';
    try {
      const url = `${rawUrl(repo, 'registry.json')}?t=${Date.now()}`;
      const data = await fetchJson(url, { token, timeoutMs: 15000 });
      state.registry = normalizeRegistry(data);
      state.registry.repo = repo;
      persistRegistry();
      state.statusNote = `Catalog synced (${state.registry.tools.length} tool${state.registry.tools.length === 1 ? '' : 's'})`;
      return state.registry;
    } catch (err) {
      const msg = String(err?.message || err);
      state.error = msg.includes('Failed to fetch') || msg.includes('aborted') || msg.includes('timeout')
        ? 'Tool server catalog load failed. Check internet, then tap TOOLS again.'
        : `Tool server sync failed: ${msg}`;
      return null;
    } finally { state.loading = false; }
  },

  async downloadToDrive(toolId) {
    const tool = (state.registry?.tools || []).find(t => t.id === toolId);
    if (!tool) throw new Error('Tool not found in catalog. Open TOOLS and refresh.');
    if (!storageMode()) throw new Error('Choose storage first in STORAGE, then install the tool.');
    if (storageMode() !== 'mobile' && !Drive.connected()) throw new Error('Connect Google Drive in STORAGE first, then install the tool.');
    const { repo, token } = getCfg();

    state.activeDownloadId = toolId;
    state.error = '';
    // Progress is transient UI only. Never write an "installing"/"error" entry
    // into the installed list — DOWNLOADED must show real installs only.
    delete state.failed[toolId];
    state.progress = { id: toolId, name: tool.name, pct: 0, text: 'Downloading…' };

    const files = Array.isArray(tool.files) ? tool.files : [];
    if (!files.length) throw new Error('Tool has no downloadable files.');

    const uploaded = [];
    let doneFiles = 0;
    const totalFiles = files.length + 2; // + manifest + index
    const bump = (text, fileFrac = 0) => {
      const pct = Math.max(0, Math.min(99, Math.round(((doneFiles + fileFrac) / totalFiles) * 100)));
      state.progress = { id: toolId, name: tool.name, pct, text };
      // Repaint live progress without waiting for the install to finish.
      const now = Date.now();
      if (typeof state._notify === 'function' && (now - state._lastNotify > 120 || pct === 99)) {
        state._lastNotify = now;
        try { state._notify(); } catch {}
      }
    };

    try {
      // Download all files first (no Drive folder/files created before real download succeeds).
      // Large ZIP archives are OPTIONAL: the actual skill text lives in
      // skills-bundle.json, so a slow/failed 6 MB archive must not break install.
      const downloaded = [];
      const optionalSkipped = [];
      for (const file of files) {
        const fname = String(file.name || file.path?.split('/').pop() || 'file.bin');
        const optional = /\.zip$/i.test(fname) || (Number(file.sizeBytes) || 0) > 2 * 1024 * 1024;
        bump(`Downloading ${fname}…`, 0);
        try {
          const dl = await fetchBufferWithFallback(file, repo, token, (received, total) => {
            const frac = total ? Math.min(1, received / total) : 0.2;
            bump(`Downloading ${fname} (${fmtSize(received)}${total ? ` / ${fmtSize(total)}` : ''})`, frac * 0.75);
          });
          downloaded.push({ file, fname, dl });
          bump(`Downloaded ${fname}`, 0);
        } catch (e) {
          if (!optional) throw e;
          optionalSkipped.push(fname);
        }
        doneFiles += 1;
      }

      if (storageMode() === 'mobile') {
        bump('Saving to Mobile Storage…', 0.8);
        const localNames = [];
        for (const item of downloaded) {
          const text = item.dl.mimeType && /json|text|javascript|xml|yaml|toml|md/i.test(item.dl.mimeType)
            ? new TextDecoder().decode(item.dl.bytes)
            : uint8ToBase64(item.dl.bytes);
          await localToolWrite(tool.id, item.fname, text);
          localNames.push(item.fname);
        }
        await localToolWrite(tool.id, 'manifest.json', JSON.stringify({ ...tool, installedAt: nowIso(), installState: 'installed', storage: { provider: 'mobile', folderPath: `Mobile Storage/Tools/${tool.id}` } }, null, 2));
        const skills = Array.isArray(tool.skills) ? tool.skills : [];
        await localToolWrite(tool.id, 'skill-index.json', JSON.stringify({ toolId: tool.id, toolName: tool.name, version: tool.version, updatedAt: nowIso(), skills }, null, 2));
        if (tool.skillIndex) {
          try {
            const res = await fetchJson(rawUrl(repo, `tools/${tool.id}/${tool.skillIndex}`), { token, timeoutMs: 10000 });
            await localToolWrite(tool.id, tool.skillIndex, JSON.stringify(res, null, 2));
          } catch {}
        }
        const record = {
          id: tool.id, name: tool.name, version: tool.version, description: tool.description || '',
          logo: tool.logo || '', entry: tool.entry || '', aiDeclaration: tool.aiDeclaration || null,
          skills, skillCount: skills.length, installedAt: nowIso(), status: 'installed',
          storageMode: 'mobile', driveFolderPath: `Mobile Storage/Tools/${tool.id}`,
          uploadedFiles: localNames.map(name => ({ name, size: 0 })),
          sizeBytes: tool.sizeBytes || 0, sourceRepo: repo,
        };
        state.installed[tool.id] = record;
        persistInstalled();
        try { window.dispatchEvent(new CustomEvent('jarvis-tools-changed', { detail: { action: 'install', toolId: tool.id } })); } catch {}
        state.progress = { id: toolId, name: tool.name, pct: 100, text: 'Installed successfully.' };
        state.statusNote = `${tool.name} installed to Mobile Storage. Skills are ready to use.`;
        return record;
      }

      bump('Checking Google Drive…', 0);
      // ensureSubfolder returns the folder ID string (not an object).
      const folderId = await Drive.ensureSubfolder(`Tools/${tool.id}`);

      // Upload downloaded files into THAT tool folder.
      let uploadCount = 0;
      for (const item of downloaded) {
        const { fname, dl, file } = item;
        bump(`Saving ${fname} to Drive…`, (uploadCount / Math.max(1, downloaded.length)) * 0.2);
        const uploadedFile = await Drive.uploadBinary(fname, dl.bytes, dl.mimeType || file.mimeType || 'application/octet-stream', folderId);
        uploaded.push({ name: fname, fileId: uploadedFile?.id || null, size: dl.bytes.byteLength, source: dl.source });
        uploadCount += 1;
      }

      // save manifest
      bump('Saving manifest…', 0.1);
      const manifest = { ...tool, installedAt: nowIso(), installState: 'installed', storage: { provider: 'google_drive', folderId, folderPath: `JARVIS STORAGE/Tools/${tool.id}` } };
      await Drive.upload('manifest.json', JSON.stringify(manifest, null, 2), folderId);
      doneFiles += 1;

      // save skill index (local + drive)
      const skills = Array.isArray(tool.skills) ? tool.skills : [];
      const skillIndex = { toolId: tool.id, toolName: tool.name, version: tool.version, updatedAt: nowIso(), skills };
      bump('Saving skill index…', 0.2);
      await Drive.upload('skill-index.json', JSON.stringify(skillIndex, null, 2), folderId);
      doneFiles += 1;

      const record = {
        id: tool.id,
        name: tool.name,
        version: tool.version,
        description: tool.description || '',
        logo: tool.logo || '',
        entry: tool.entry || '',
        aiDeclaration: tool.aiDeclaration || null,
        skills,
        skillCount: skills.length,
        installedAt: nowIso(),
        status: 'installed',
        storageMode: 'jarvis',
        driveFolderId: folderId,
        driveFolderPath: `JARVIS STORAGE/Tools/${tool.id}`,
        uploadedFiles: uploaded,
        sizeBytes: tool.sizeBytes || uploaded.reduce((a, f) => a + (Number(f.size) || 0), 0),
        sourceRepo: repo,
      };
      state.installed[tool.id] = record;
      // keep old key removed
      if (tool.id === 'game-build-skill') delete state.installed['fast-game-tool'];
      persistInstalled();

      // update _index.json in Tools root (best effort)
      try {
        const toolsFolderId = await Drive.ensureSubfolder('Tools');
        const idx = { server: state.registry?.server || 'JARVIS TOOL SERVER', updatedAt: nowIso(), installed: getInstalledList().map(t => ({ id: t.id, name: t.name, version: t.version, status: t.status, skillCount: t.skillCount || (t.skills||[]).length, installedAt: t.installedAt, driveFolderPath: t.driveFolderPath })) };
        await Drive.upload('_index.json', JSON.stringify(idx, null, 2), toolsFolderId);
      } catch {}

      state.progress = { id: toolId, name: tool.name, pct: 100, text: 'Installed successfully.' };
      state.statusNote = `${tool.name} installed. Skills are ready to use.`;
      try { window.dispatchEvent(new CustomEvent('jarvis-tools-changed', { detail: { action: 'install', toolId: tool.id, folderId } })); } catch {}
      return record;
    } catch (err) {
      const raw = String(err?.message || err);
      // Keep error text short and human (strip HTTP jargon for the UI).
      const msg = /404|not found/i.test(raw) ? 'File not found on server'
        : /401|403|expired|session/i.test(raw) ? 'Drive session expired'
        : /429|500|502|503/i.test(raw) ? 'Server busy, try again'
        : /fetch|network|timeout|abort/i.test(raw) ? 'Network error'
        : raw.slice(0, 60);
      state.failed[toolId] = msg;
      state.error = `Install failed · ${msg}`;
      state.progress = null;
      throw err;
    } finally {
      state.activeDownloadId = null;
      setTimeout(() => { if (state.progress?.id === toolId && state.progress.pct === 100) { state.progress = null; } }, 1200);
    }
  },

  /**
   * Re-adopt tools already present in this account's Drive on reconnect.
   * No download / re-install: a folder with manifest.json is already installed.
   */
  async adoptFromDrive() {
    if (storageMode() !== 'jarvis' || !Drive.connected()) return false;
    let changed = false;
    try {
      const toolsFolderId = await Drive.ensureSubfolder('Tools');
      const items = await Drive.list(toolsFolderId, { force: true }) || [];
      for (const dir of items) {
        const id = String(dir?.name || '').trim();
        if (!dir.dir || !id || id.startsWith('_')) continue;
        const existing = state.installed[id];
        if (existing?.status === 'installed' && existing.driveFolderId) continue;
        let files = [];
        try { files = await Drive.list(dir.id, { force: false }) || []; } catch { continue; }
        const manifestFile = files.find(f => !f.dir && String(f.name).toLowerCase() === 'manifest.json');
        if (!manifestFile) continue;
        let manifest = {};
        try { manifest = JSON.parse(await Drive.readText(manifestFile.id)) || {}; } catch {}
        const known = (state.registry?.tools || []).find(t => t.id === id);
        const skills = Array.isArray(manifest.skills) ? manifest.skills
          : Array.isArray(known?.skills) ? known.skills : [];
        const uploadedFiles = files.filter(f => !f.dir && f.name.toLowerCase() !== 'manifest.json')
          .map(f => ({ name: f.name, fileId: f.id, size: Number(f.size) || 0 }));
        state.installed[id] = {
          id,
          name: manifest.name || known?.name || id,
          version: manifest.version || known?.version || '1.0.0',
          description: manifest.description || known?.description || '',
          logo: manifest.logo || known?.logo || '',
          entry: manifest.entry || known?.entry || '',
          aiDeclaration: manifest.aiDeclaration || known?.aiDeclaration || null,
          skills,
          skillCount: skills.length,
          installedAt: manifest.installedAt || existing?.installedAt || nowIso(),
          status: 'installed',
          storageMode: 'jarvis',
          driveFolderId: dir.id,
          driveFolderPath: `JARVIS STORAGE/Tools/${id}`,
          uploadedFiles,
          sizeBytes: Number(manifest.sizeBytes) || known?.sizeBytes || uploadedFiles.reduce((a, f) => a + (Number(f.size) || 0), 0),
          sourceRepo: manifest.repo || known?.sourceRepo || '',
        };
        changed = true;
      }
    } catch { /* Drive temporarily unreachable: keep current state */ }
    if (changed) persistInstalled();
    return changed;
  },

  /** Verify installed tools really have their manifest in Drive. Offline/expired = no change. */
  async verifyInstalled() {
    if (storageMode() !== 'jarvis' || !Drive.connected()) return false;
    if (state._verifyPromise) return state._verifyPromise;
    state._verifyPromise = (async () => {
      let changed = await this.adoptFromDrive();
      for (const rec of getInstalledList()) {
        if (rec.status !== 'installed') continue;
        // Old broken installs saved driveFolderId as undefined (wrong folder.id bug).
        if (!rec.driveFolderId) {
          state.installed[rec.id] = {
            ...rec,
            status: 'needs_reinstall',
            error: 'Previous install was incomplete. Reinstall to save files in the correct tool folder.',
          };
          changed = true;
          continue;
        }
        try {
          // Only mark missing on real 404 or trashed folder. Network/401/offline
          // errors must NEVER demote a genuinely installed tool to needs_reinstall.
          const folder = await Drive.getFile(rec.driveFolderId);
          if (!folder?.id || folder.trashed) {
            const e = new Error('not found');
            e.status = 404;
            throw e;
          }
          const items = await Drive.list(rec.driveFolderId, { force: true });
          const hasManifest = (items || []).some(f => !f.dir && f.name.toLowerCase() === 'manifest.json');
          if (!hasManifest) {
            state.installed[rec.id] = {
              ...rec,
              status: 'needs_reinstall',
              error: 'Installed files are missing in Drive. Install again.',
            };
            changed = true;
          }
        } catch (err) {
          if (err?.status === 404) {
            state.installed[rec.id] = {
              ...rec,
              status: 'needs_reinstall',
              error: 'Tool folder was removed from Drive. Install again.',
            };
            changed = true;
          }
          /* expired token (401), rate limit, or network hiccup: keep installed state */
        }
      }
      if (changed) persistInstalled();
      return changed;
    })().finally(() => { state._verifyPromise = null; });
    return state._verifyPromise;
  },

  async uninstall(toolId, { removeDriveFiles = true } = {}) {
    const rec = state.installed[toolId];
    state.removingId = toolId;
    if (typeof state._notify === 'function') { try { state._notify(); } catch {} }
    try {
      if (removeDriveFiles) {
        await localToolRemove(toolId);
        try { window.__jarvisVaultRemoveTool?.(toolId); } catch {}
        if (Drive.connected()) {
          const targetIds = new Set();
          if (rec?.driveFolderId) targetIds.add(rec.driveFolderId);
          let toolsFolderId = null;
          try {
            toolsFolderId = await Drive.ensureSubfolder('Tools');
            const kids = await Drive.list(toolsFolderId, { force: true }) || [];
            for (const f of kids) {
              if (f?.dir && String(f.name || '').trim().toLowerCase() === String(toolId).toLowerCase()) {
                targetIds.add(f.id);
              }
            }
          } catch {}
          for (const fid of targetIds) {
            await deleteDriveTree(fid);
          }
          if (toolsFolderId) {
            try {
              Drive.invalidateList(toolsFolderId);
              const idx = {
                server: state.registry?.server || 'JARVIS TOOL SERVER',
                updatedAt: nowIso(),
                installed: Object.values(state.installed || {})
                  .filter(t => t && t.id !== toolId && t.status === 'installed')
                  .map(t => ({ id: t.id, name: t.name, version: t.version, status: t.status, skillCount: t.skillCount || (t.skills || []).length, installedAt: t.installedAt, driveFolderPath: t.driveFolderPath })),
              };
              await Drive.upload('_index.json', JSON.stringify(idx, null, 2), toolsFolderId);
            } catch {}
          }
        }
      }
      delete state.installed[toolId];
      delete state.failed[toolId];
      persistInstalled();
      state.statusNote = `Removed ${rec?.name || toolId} from Tool Store & Storage.`;
      try { window.dispatchEvent(new CustomEvent('jarvis-tools-changed', { detail: { action: 'uninstall', toolId, driveFolderId: rec?.driveFolderId || null } })); } catch {}
    } finally {
      state.removingId = null;
    }
  },

  async removeInstalled(toolId) { await this.uninstall(toolId, { removeDriveFiles: true }); },

  renderHtml() {
    const registry = state.registry;
    const tools = Array.isArray(registry?.tools) ? registry.tools : [];
    // DOWNLOADED / SKILLS show only genuinely installed tools, never a download
    // or failed attempt.
    const installedList = getInstalledList().filter(t => t.status === 'installed');
    const skillsList = getInstalledSkills();
    const online = !!registry;
    const driveReady = Drive.connected();
    const storeReady = toolStoreReady();
    const mode = storageMode();

    const renderCard = (t) => {
      const inst = state.installed[t.id];
      const isInstalled = inst?.status === 'installed';
      const isInstalling = state.activeDownloadId === t.id;
      const err = state.failed[t.id] || (inst?.status === 'needs_reinstall' ? (inst.error || 'Reinstall needed') : '');
      const isError = !isInstalled && !!err;
      const pct = (state.progress?.id === t.id) ? state.progress.pct : (isInstalled ? 100 : 0);
      const statusText = isInstalling ? (state.progress?.text || 'Installing…')
        : isInstalled ? `Ready · ${inst.skillCount || (inst.skills||[]).length || 0} skills`
        : isError ? err
        : `${fmtSize(t.sizeBytes)} · ${etaLabel(t.sizeBytes)}`;
      const btnLabel = isInstalling ? `${pct}%` : isInstalled ? 'INSTALLED ✓' : isError ? 'RETRY' : 'INSTALL';
      const shortDesc = String(t.description || '').split(/[.:]/)[0].trim().slice(0, 64) || 'Tool pack';
      return `
        <div class="ts-card ${isInstalled ? 'installed' : ''}">
          <div class="ts-logo">${t.logo ? `<img src="${esc(t.logo)}" alt="">` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M12 22V12M21 7l-9 5M3 7l9 5"/></svg>`}</div>
          <div class="ts-meta">
            <b>${esc(t.name)}</b>
            <small>${esc(shortDesc)}</small>
            <div class="ts-tags"><span>${esc(fmtSize(t.sizeBytes))}</span><span>${esc(etaLabel(t.sizeBytes))}</span><span>${inst && isInstalled ? `${inst.skillCount || (inst.skills||[]).length || 0} skills` : `${t.skillCount || (t.skills||[]).length || 0} skills`}</span></div>
            <div class="ts-status ${isError ? 'bad' : (isInstalled ? 'ok' : '')}">${esc(statusText)}</div>
            ${isInstalling ? `<div class="ts-progress"><div class="ts-progress-bar" style="width:${pct}%"></div></div>` : ''}
          </div>
          <button type="button" class="tool-btn ${isInstalled ? '' : 'primary'}" data-ts-install="${esc(t.id)}" ${isInstalling ? 'disabled' : ''}>${btnLabel}</button>
        </div>`;
    };

    const renderInstalled = (t) => {
      const isRm = state.removingId === t.id;
      const where = (t.storageMode || mode) === 'mobile' ? 'Mobile Storage' : 'JARVIS STORAGE';
      return `
      <div class="ts-card installed">
        <div class="ts-logo">${t.logo ? `<img src="${esc(t.logo)}" alt="">` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M12 22V12M21 7l-9 5M3 7l9 5"/></svg>`}</div>
        <div class="ts-meta">
          <b>${esc(t.name)}</b>
          <small>Installed in ${where} · ready to use</small>
          <div class="ts-tags"><span>v${esc(t.version || '1.0.0')}</span><span>${esc(String(t.skillCount || (t.skills||[]).length || 0))} skills</span><span>READY</span></div>
        </div>
        <div class="ts-actions">
          <button type="button" class="tool-btn ${state._confirmRemove === t.id ? 'primary' : ''}" data-ts-rm="${esc(t.id)}" ${isRm ? 'disabled' : ''}>${isRm ? 'REMOVING…' : state._confirmRemove === t.id ? 'CONFIRM REMOVE' : 'REMOVE'}</button>
        </div>
      </div>`;
    };

    let body = '';
    if (!storeReady) {
      // No chosen storage / no Drive connection = no tools at all, including TOOLS.
      body = !mode
        ? `<div class="ts-empty"><div class="ts-empty-ico">💾</div><h3>CHOOSE STORAGE FIRST</h3><p>Pick where JARVIS should install tools: on this device or in your Google Drive.</p><div class="ts-choice"><button type="button" class="tool-btn primary" data-ts-mode="mobile">MOBILE STORAGE</button><button type="button" class="tool-btn" data-ts-mode="jarvis">JARVIS STORAGE</button></div></div>`
        : `<div class="ts-empty"><div class="ts-empty-ico">🔒</div><h3>CONNECT JARVIS STORAGE</h3><p>Tools are installed into Google Drive. Connect your Google account to browse and install tools.</p><button type="button" class="tool-btn primary" data-ts-connect="1">CONNECT GOOGLE DRIVE</button></div>`;
    } else if (state.slot === 'downloaded') {
      body = installedList.length ? `<div class="ts-list">${installedList.map(renderInstalled).join('')}</div>`
        : `<div class="ts-empty"><div class="ts-empty-ico">📦</div><h3>NO INSTALLED TOOLS</h3><p>Install a tool from TOOLS tab. It will be saved to <code>JARVIS STORAGE/Tools/&lt;tool-id&gt;/</code> and become ready to use.</p></div>`;
    } else if (state.slot === 'skills') {
      // Group skills by their tool folder, as the user asked: one tool folder = its own skills.
      const groups = new Map();
      for (const sk of skillsList) {
        if (!groups.has(sk.toolId)) groups.set(sk.toolId, { name: sk.toolName, items: [], path: state.installed[sk.toolId]?.driveFolderPath || `JARVIS STORAGE/Tools/${sk.toolId}` });
        groups.get(sk.toolId).items.push(sk);
      }
      body = groups.size ? `<div class="ts-skill-groups">${[...groups.entries()].map(([id, g]) => `
        <div class="ts-skill-group">
          <div class="ts-skill-group-head">📁 ${esc(g.name)} <small>${esc(id)} · ${g.items.length} skills</small></div>
          <div class="ts-list">${g.items.map(sk => `
            <div class="ts-card"><div class="ts-logo skill">⚡</div><div class="ts-meta"><b>${esc(sk.name)}</b><small>${esc(sk.description || '')}</small><div class="ts-tags"><span>${esc(g.path)}</span><span>READY</span></div></div><span class="ts-badge ok">LEARNED</span></div>`).join('')}</div>
        </div>`).join('')}</div>`
        : `<div class="ts-empty"><div class="ts-empty-ico">⚡</div><h3>NO SKILLS READY</h3><p>Install a tool first. Each tool folder’s skills will appear here grouped by tool, and JARVIS will use them when needed.</p></div>`;
    } else {
      body = tools.length ? `<div class="ts-list">${tools.map(renderCard).join('')}</div>`
        : `<div class="ts-empty"><div class="ts-empty-ico">🧩</div><h3>${online ? 'NO TOOLS PUBLISHED YET' : 'TOOL STORE OFFLINE'}</h3><p>${online ? 'New tools will appear here automatically when published. No app update needed.' : 'Open TOOLS with internet connected to load the public catalog.'}</p></div>`;
    }

    return `
      <div class="ts-wrap">
        <div class="ts-slots" role="tablist" aria-label="Tool views">
          <button type="button" class="ts-slot ${state.slot === 'tools' ? 'active' : ''}" data-ts-slot="tools"><span class="ts-slot-lbl">TOOLS</span><small>${storeReady ? tools.length : 0}</small></button>
          <button type="button" class="ts-slot ${state.slot === 'downloaded' ? 'active' : ''}" data-ts-slot="downloaded"><span class="ts-slot-lbl">DOWNLOADED</span><small>${installedList.length}</small></button>
          <button type="button" class="ts-slot ${state.slot === 'skills' ? 'active' : ''}" data-ts-slot="skills"><span class="ts-slot-lbl">SKILLS</span><small>${skillsList.length}</small></button>
        </div>
        <div class="ts-bar">
          <span class="ts-dot ${online ? 'on' : ''}"></span>
          <span class="ts-bar-txt">${state.loading ? 'Syncing…' : (online ? 'Store Online' : 'Store Offline')} · Drive ${driveReady ? 'Connected' : 'Not connected'}</span>
        </div>
        ${state.error ? `<div class="ts-banner bad">${esc(state.error)}</div>` : (state.statusNote ? `<div class="ts-banner ok">${esc(state.statusNote)}</div>` : '')}
        ${body}
      </div>`;
  },

  bind(rootEl, rerender, toast) {
    const wrap = rootEl?.querySelector('.ts-wrap');
    if (!wrap) return;
    state._notify = rerender;
    // Check installed tools against Drive at most once a minute (never clears state offline).
    const now = Date.now();
    if (!state._lastVerify || (now - state._lastVerify) > 60000) {
      state._lastVerify = now;
      this.verifyInstalled().then(changed => { if (changed) rerender(); }).catch(() => {});
    }
    wrap.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-ts-slot], [data-ts], [data-ts-install], [data-ts-rm], [data-ts-connect], [data-ts-mode]');
      if (!btn) return;
      if (btn.dataset.tsMode) {
        const chosen = btn.dataset.tsMode;
        try { localStorage.setItem(STORAGE_MODE_KEY, chosen); } catch {}
        state.error = '';
        if (chosen === 'jarvis' && !Drive.connected()) {
          rerender();
          try {
            localStorage.setItem('jarvis_oauth_origin', 'tools');
            localStorage.removeItem('jarvis_open_storage_after_auth');
            await Drive.connect();
            await this.verifyInstalled();
          } catch (err) {
            state.error = 'Connect Google Drive to use JARVIS STORAGE.';
          }
        }
        rerender();
        if (toast) toast(chosen === 'mobile' ? 'Mobile Storage selected.' : 'JARVIS STORAGE selected.');
        return;
      }
      if (btn.dataset.tsConnect) {
        state.error = ''; rerender();
        try {
          localStorage.setItem('jarvis_oauth_origin', 'tools');
          localStorage.removeItem('jarvis_open_storage_after_auth');
          await Drive.connect();
          await this.verifyInstalled();
        } catch (err) {
          state.error = 'Drive connection failed. Try again.';
        }
        rerender();
        return;
      }
      if (btn.dataset.tsSlot) { state.slot = btn.dataset.tsSlot; rerender(); return; }
      const installId = btn.dataset.tsInstall;
      if (installId) {
        if (state.activeDownloadId) return;
        // if installed and same version, no fake reinstall
        const tool = (state.registry?.tools || []).find(t => t.id === installId);
        const inst = state.installed[installId];
        if (tool && inst?.status === 'installed' && inst?.version === tool.version) { if (toast) toast(`${tool.name} already installed.`); return; }
        state.error = ''; rerender();
        try {
          await this.downloadToDrive(installId);
          rerender();
          if (toast) toast(`${tool?.name || 'Tool'} installed and ready.`);
        } catch (err) {
          rerender();
          if (toast) toast(state.failed[installId] || 'Install failed', 4500);
        }
        return;
      }
      const rmId = btn.dataset.tsRm;
      if (rmId) {
        if (state._confirmRemove !== rmId) {
          state._confirmRemove = rmId;
          rerender();
          if (toast) toast('Tap REMOVE again to confirm. Tool files will be deleted.', 3500);
          setTimeout(() => { if (state._confirmRemove === rmId) { state._confirmRemove = null; try { rerender(); } catch {} } }, 5000);
          return;
        }
        state._confirmRemove = null;
        try {
          await this.removeInstalled(rmId);
          rerender();
          if (toast) toast('Removed from tool store and storage.');
        } catch (err) {
          rerender();
          if (toast) toast('Could not remove storage files.');
        }
      }
    });
  }
};
