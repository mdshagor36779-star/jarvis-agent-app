/**
 * JARVIS STORAGE — a small on-device file vault.
 *
 * Files created by the agent, notes, project data and exports live here so the
 * phone's own storage does not fill up. Everything is stored in localStorage
 * on this device (and optionally mirrored to the user's Google Drive by
 * js/drive.js). Paths look like "/projects/website/index.html".
 */

const KEY = 'jarvis_agent_v2_vault';
const DEFAULTS = ['/projects', '/data', '/notes', '/exports'];
const MAX_BYTES = 3.5 * 1024 * 1024; // keep localStorage healthy

function norm(path) {
  let p = String(path || '/').trim().replace(/\\/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/+/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (raw && Array.isArray(raw.dirs) && Array.isArray(raw.files)) return raw;
  } catch { /* ignore */ }
  return { dirs: [...DEFAULTS], files: [] };
}

function notifyChanged() {
  try { window.__jarvisVaultChanged?.(); } catch {}
}

function save(state) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
    notifyChanged();
    return true;
  } catch (e) {
    console.warn('vault save failed', e);
    return false;
  }
}

function bytesOf(text) {
  return new Blob([String(text || '')]).size;
}

function parentOf(path) {
  const p = norm(path);
  if (p === '/') return '/';
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

function baseOf(path) {
  const p = norm(path);
  return p === '/' ? '' : p.slice(p.lastIndexOf('/') + 1);
}

function ensureParents(state, path) {
  let cur = '';
  for (const part of norm(path).split('/').filter(Boolean)) {
    cur += '/' + part;
    if (!state.dirs.includes(cur)) state.dirs.push(cur);
  }
}

function isDir(state, path) {
  const p = norm(path);
  return state.dirs.includes(p) || p === '/';
}

function uniquePath(state, folder, name, isFolder) {
  let candidate = norm(folder + '/' + name);
  let n = 2;
  while (state.dirs.includes(candidate) || state.files.some(f => f.path === candidate)) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    candidate = norm(`${folder}/${stem} (${n})${ext}`);
    n++;
  }
  return candidate;
}

export const Vault = {
  ensureDefaults() {
    const state = load();
    let changed = false;
    for (const d of DEFAULTS) {
      if (!state.dirs.includes(d)) { state.dirs.push(d); changed = true; }
    }
    if (changed) save(state);
    return state;
  },

  root() { return '/'; },

  usage() {
    const state = load();
    const used = state.files.reduce((n, f) => n + bytesOf(f.text), 0);
    return {
      used,
      limit: MAX_BYTES,
      files: state.files.length,
      folders: state.dirs.length,
      percent: Math.min(100, Math.round((used / MAX_BYTES) * 100)),
    };
  },

  list(path = '/') {
    this.ensureDefaults();
    const state = load();
    const p = norm(path);
    const entries = [];
    for (const d of state.dirs) {
      if (d === p) continue;
      if (parentOf(d) === p) entries.push({ name: baseOf(d), path: d, dir: true, size: 0, updatedAt: 0 });
    }
    for (const f of state.files) {
      if (parentOf(f.path) === p) {
        entries.push({
          name: baseOf(f.path), path: f.path, dir: false,
          size: bytesOf(f.text), updatedAt: f.updatedAt || 0,
        });
      }
    }
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return entries;
  },

  mkdir(path) {
    const state = load();
    this.ensureDefaults();
    const p = norm(path);
    if (p === '/' || isDir(state, p)) return { ok: false, error: 'Folder already exists' };
    if (state.files.some(f => f.path === p)) return { ok: false, error: 'A file has this name' };
    ensureParents(state, p);
    if (!save(state)) return { ok: false, error: 'No space left on device' };
    return { ok: true, path: p };
  },

  write(path, text, opts = {}) {
    const state = load();
    this.ensureDefaults();
    let p = norm(path);
    if (isDir(state, p)) return { ok: false, error: 'A folder has this name' };
    if (opts.overwrite === false) {
      p = uniquePath(state, parentOf(p), baseOf(p), false);
    }
    const body = String(text ?? '');
    const size = bytesOf(body);
    if (this.usage().used + size > MAX_BYTES) {
      return { ok: false, error: 'JARVIS STORAGE is full. Delete old files or link Google Drive.' };
    }
    ensureParents(state, parentOf(p));
    const existing = state.files.find(f => f.path === p);
    if (existing) {
      existing.text = body;
      existing.updatedAt = Date.now();
    } else {
      state.files.push({ path: p, text: body, updatedAt: Date.now(), createdAt: Date.now() });
    }
    if (!save(state)) return { ok: false, error: 'No space left on device' };
    return { ok: true, path: p, size };
  },

  read(path) {
    const state = load();
    const f = state.files.find(x => x.path === norm(path));
    if (!f) return null;
    return { path: f.path, text: f.text, updatedAt: f.updatedAt };
  },

  remove(path) {
    const state = load();
    const p = norm(path);
    const beforeDirs = state.dirs.length;
    const beforeFiles = state.files.length;
    state.dirs = state.dirs.filter(d => d !== p && !d.startsWith(p + '/'));
    state.files = state.files.filter(f => f.path !== p && !f.path.startsWith(p + '/'));
    if (!save(state)) return { ok: false, error: 'Could not update storage' };
    return { ok: true, removed: (beforeDirs - state.dirs.length) + (beforeFiles - state.files.length) };
  },

  rename(path, newName) {
    const state = load();
    const p = norm(path);
    const name = String(newName || '').replace(/[\/\\]/g, '').trim();
    if (!name) return { ok: false, error: 'Name required' };
    const target = norm(parentOf(p) + '/' + name);
    if (target === p) return { ok: true, path: p };
    if (isDir(state, p)) {
      if (state.dirs.includes(target)) return { ok: false, error: 'Name already used' };
      const move = (x) => x === p ? target : target + x.slice(p.length);
      state.dirs = state.dirs.map(d => d === p || d.startsWith(p + '/') ? move(d) : d);
      state.files = state.files.map(f => f.path === p || f.path.startsWith(p + '/') ? { ...f, path: move(f.path) } : f);
    } else {
      const f = state.files.find(x => x.path === p);
      if (!f) return { ok: false, error: 'File not found' };
      if (state.dirs.includes(target) || state.files.some(x => x.path === target)) {
        return { ok: false, error: 'Name already used' };
      }
      f.path = target;
      f.updatedAt = Date.now();
    }
    if (!save(state)) return { ok: false, error: 'Could not update storage' };
    return { ok: true, path: target };
  },

  /** Save a project bundle: { name, files: { 'index.html': '…' } } */
  saveProject(name, files, folder = '/projects') {
    const safe = String(name || 'project').replace(/[^\w .-]+/g, '_').trim() || 'project';
    const base = norm(folder + '/' + safe);
    const out = [];
    this.mkdir(base);
    for (const [rel, body] of Object.entries(files || {})) {
      const clean = String(rel).replace(/^\/+/, '').replace(/\.\./g, '');
      const res = this.write(base + '/' + clean, body);
      out.push({ file: clean, ok: !!res.ok, error: res.error });
    }
    return { folder: base, files: out };
  },

  exportAll() {
    const state = load();
    return JSON.stringify({ app: 'JARVIS', exportedAt: new Date().toISOString(), ...state }, null, 2);
  },

  /** True when at least one real file has been saved. */
  hasFiles() {
    return load().files.length > 0;
  },

  /** Replace the vault with a previously exported JSON blob. */
  importAll(json) {
    let data;
    try { data = JSON.parse(String(json || '')); } catch { return { ok: false, error: 'Invalid backup file' }; }
    if (!data || !Array.isArray(data.dirs) || !Array.isArray(data.files)) {
      return { ok: false, error: 'Not a JARVIS storage backup' };
    }
    const state = {
      dirs: data.dirs.filter(d => typeof d === 'string').slice(0, 4000),
      files: data.files
        .filter(f => f && typeof f.path === 'string' && typeof f.text === 'string')
        .slice(0, 4000)
        .map(f => ({ path: f.path, text: f.text, updatedAt: f.updatedAt || Date.now(), createdAt: f.createdAt || Date.now() })),
    };
    for (const d of DEFAULTS) if (!state.dirs.includes(d)) state.dirs.push(d);
    if (!save(state)) return { ok: false, error: 'No space left on device' };
    return { ok: true, files: state.files.length };
  },
};

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(2) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
}
