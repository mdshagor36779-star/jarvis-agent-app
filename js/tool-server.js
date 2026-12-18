/**
 * JARVIS Public GitHub Tool Server Client & 3-Slot Tool Manager UI.
 * Slots:
 *   1. TOOLS      - Latest tools published to the public GitHub repo
 *   2. DOWNLOADED - Tools saved onto Google Drive (JARVIS STORAGE/Tools/<id>/)
 *   3. SKILLS     - AI skills provided by the downloaded tools
 */
import { Store } from './store.js?v=2026-12-15-15';
import { Drive } from './drive.js?v=2026-12-15-15';

const DEFAULT_REPO = 'mdshagor36779-star/jarvis-tools-server';
const CACHE_KEY = 'jarvis_tool_server_cache_v1';
const INSTALLED_KEY = 'jarvis_tool_server_installed_v1';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function readJson(k, fallback) {
  try { return JSON.parse(localStorage.getItem(k) || 'null') ?? fallback; } catch { return fallback; }
}

const state = {
  slot: 'tools', // 'tools' | 'downloaded' | 'skills'
  loading: false,
  error: '',
  statusNote: '',
  showConfig: false,
  registry: readJson(CACHE_KEY, null),
  installed: readJson(INSTALLED_KEY, {}),
  downloadingId: '',
};

function cfg() {
  const s = Store.getSettings();
  return {
    repo: (s.ghToolRepo || DEFAULT_REPO).trim() || DEFAULT_REPO,
    token: (s.ghToolToken || '').trim(),
  };
}

function saveInstalled() {
  try { localStorage.setItem(INSTALLED_KEY, JSON.stringify(state.installed)); } catch {}
}

async function fetchRepoFile(path, asBytes = false) {
  const { repo, token } = cfg();
  const cleanPath = String(path || '').replace(/^\/+/, '');
  const url = `https://api.github.com/repos/${repo}/contents/${cleanPath}?t=${Date.now()}`;
  const headers = {
    Accept: 'application/vnd.github.raw+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  // Public tool server works without any token. A token is optional and only
  // raises GitHub's unauthenticated rate limit.
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    throw new Error(`Tool server access error (HTTP ${res.status}). Check the repo and optional Token.`);
  }
  if (!res.ok) throw new Error(`Server error (HTTP ${res.status})`);
  if (asBytes) return new Uint8Array(await res.arrayBuffer());
  return res.text();
}

function extractSkills(installedMap) {
  const out = [];
  Object.values(installedMap || {}).forEach(tool => {
    const list = Array.isArray(tool.skills) ? tool.skills
      : (tool.aiDeclaration ? [{ name: tool.aiDeclaration.name || tool.id, description: tool.aiDeclaration.description || tool.description || '' }] : []);
    list.forEach(sk => {
      out.push({
        toolId: tool.id,
        toolName: tool.name || tool.id,
        name: sk.name || tool.id,
        description: sk.description || tool.description || 'Downloaded AI capability',
      });
    });
  });
  return out;
}

export const ToolServer = {
  repoUrl() {
    return `https://github.com/${cfg().repo}`;
  },

  getInstalledSkills() {
    return extractSkills(state.installed);
  },

  async syncRegistry() {
    // The catalog is public: sync it on every app open even with no token.
    state.loading = true;
    state.error = '';
    try {
      const txt = await fetchRepoFile('registry.json', false);
      const data = JSON.parse(txt);
      state.registry = data;
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch {}
      const count = Array.isArray(data.tools) ? data.tools.length : 0;
      state.statusNote = count ? `Public catalog synced · ${count} tool(s)` : 'Server connected · 0 tools published yet';
      return data;
    } catch (e) {
      state.error = e?.message || 'Could not reach tool server.';
      state.statusNote = '';
      return null;
    } finally {
      state.loading = false;
    }
  },

  async downloadToDrive(toolId) {
    const tools = Array.isArray(state.registry?.tools) ? state.registry.tools : [];
    const tool = tools.find(t => t.id === toolId);
    if (!tool) throw new Error('Tool not found in server.');
    if (!Drive.connected()) throw new Error('Link Google Drive in STORAGE first so files save on Drive.');

    state.downloadingId = toolId;
    try {
      const folderId = await Drive.ensureSubfolder(`Tools/${tool.id}`);
      const targetFiles = Array.isArray(tool.files) ? tool.files : [];
      const savedNames = [];
      for (const f of targetFiles) {
        let bytes;
        if (f.releaseAssetUrl) {
          // Public release assets need no auth; only send the optional token to
          // GitHub's API host, never to a third-party asset host.
          const { token } = cfg();
          const headers = { Accept: 'application/octet-stream' };
          if (token && /^https:\/\/api\.github\.com\//i.test(f.releaseAssetUrl)) {
            headers.Authorization = `Bearer ${token}`;
          }
          const r = await fetch(f.releaseAssetUrl, { headers });
          if (!r.ok) throw new Error(`Failed downloading ${f.name} (HTTP ${r.status})`);
          bytes = new Uint8Array(await r.arrayBuffer());
        } else {
          bytes = await fetchRepoFile(f.path, true);
        }
        await Drive.uploadBinary(f.name, bytes, f.mimeType || 'application/octet-stream', folderId);
        savedNames.push(f.name);
      }
      if (tool.entry) {
        const entryText = await fetchRepoFile(tool.entry, false);
        await Drive.upload('manifest.json', JSON.stringify({ ...tool, entrySource: entryText }, null, 2), folderId);
      }
      state.installed[tool.id] = {
        id: tool.id,
        name: tool.name || tool.id,
        description: tool.description || '',
        logo: tool.logo || '',
        version: tool.version || '1.0.0',
        sizeBytes: tool.sizeBytes || 0,
        skills: Array.isArray(tool.skills) ? tool.skills
          : (tool.aiDeclaration ? [{ name: tool.aiDeclaration.name || tool.id, description: tool.aiDeclaration.description || tool.description || '' }] : []),
        aiDeclaration: tool.aiDeclaration || null,
        storage: 'google_drive',
        files: savedNames,
        installedAt: Date.now(),
      };
      saveInstalled();
      state.statusNote = `${tool.name || tool.id} saved to Google Drive.`;
      return state.installed[tool.id];
    } finally {
      state.downloadingId = '';
    }
  },

  removeInstalled(toolId) {
    if (state.installed[toolId]) {
      delete state.installed[toolId];
      saveInstalled();
    }
  },

  renderHtml() {
    const { repo, token } = cfg();
    const online = !state.error && !!state.registry;
    const driveReady = Drive.connected();
    const tools = Array.isArray(state.registry?.tools) ? state.registry.tools : [];
    const downloadedList = Object.values(state.installed || {});
    const skillsList = extractSkills(state.installed);

    const renderToolCard = (t, isDownloadedTab = false) => {
      const inst = state.installed[t.id];
      const busy = state.downloadingId === t.id;
      const logoHtml = t.logo && /^https?:|^data:/i.test(t.logo)
        ? `<img src="${esc(t.logo)}" alt="" class="ts-logo-img">`
        : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M12 22V12M21 7l-9 5M3 7l9 5"/></svg>`;
      return `
        <div class="ts-card">
          <div class="ts-logo">${logoHtml}</div>
          <div class="ts-meta">
            <b>${esc(t.name || t.id)}</b>
            <small>${esc(t.description || 'Google Drive cloud tool')} · ${fmtSize(t.sizeBytes)}</small>
          </div>
          ${isDownloadedTab
            ? `<button type="button" class="tool-btn" data-ts-rm="${esc(t.id)}">REMOVE</button>`
            : `<button type="button" class="tool-btn ${inst ? '' : 'primary'}" data-ts-dl="${esc(t.id)}" ${busy ? 'disabled' : ''}>${busy ? 'SAVING…' : (inst ? 'ON DRIVE ✓' : 'DOWNLOAD')}</button>`}
        </div>`;
    };

    let bodyHtml = '';
    if (state.slot === 'downloaded') {
      bodyHtml = downloadedList.length
        ? `<div class="ts-list">${downloadedList.map(t => renderToolCard(t, true)).join('')}</div>`
        : `<div class="ts-empty">
            <div class="ts-empty-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg></div>
            <h3>NO DOWNLOADED TOOLS</h3>
            <p>Tools downloaded from the <b>TOOLS</b> tab are stored directly inside your Google Drive (<code>JARVIS STORAGE/Tools</code>) and listed here.</p>
          </div>`;
    } else if (state.slot === 'skills') {
      bodyHtml = skillsList.length
        ? `<div class="ts-list">${skillsList.map(sk => `
            <div class="ts-card">
              <div class="ts-logo skill"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg></div>
              <div class="ts-meta">
                <b>${esc(sk.name)}</b>
                <small>From ${esc(sk.toolName)} · ${esc(sk.description)}</small>
              </div>
              <span class="ts-badge ok">ACTIVE</span>
            </div>`).join('')}</div>`
        : `<div class="ts-empty">
            <div class="ts-empty-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg></div>
            <h3>NO SKILLS UNLOCKED YET</h3>
            <p>Every capability inside your downloaded tools appears here automatically so JARVIS AI can execute them seamlessly.</p>
          </div>`;
    } else {
      bodyHtml = tools.length
        ? `<div class="ts-list">${tools.map(t => renderToolCard(t, false)).join('')}</div>`
        : `<div class="ts-empty">
            <div class="ts-empty-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M12 22V12M21 7l-9 5M3 7l9 5"/></svg></div>
            <h3>${online ? 'ONLINE · 0 TOOLS YET' : 'LATEST TOOLS'}</h3>
            <p>${online
              ? 'Public catalog is live. Any new tool you publish appears here without updating the app.'
              : 'Public catalog opens automatically. Add a token in ACCESS only to raise GitHub’s rate limit.'}</p>
          </div>`;
    }

    return `
      <div class="ts-wrap">
        <div class="ts-slots" role="tablist" aria-label="Tool views">
          <button type="button" class="ts-slot ${state.slot === 'tools' ? 'active' : ''}" data-ts-slot="tools">
            <span class="ts-slot-lbl">TOOLS</span>
            <small>${tools.length}</small>
          </button>
          <button type="button" class="ts-slot ${state.slot === 'downloaded' ? 'active' : ''}" data-ts-slot="downloaded">
            <span class="ts-slot-lbl">DOWNLOADED</span>
            <small>${downloadedList.length}</small>
          </button>
          <button type="button" class="ts-slot ${state.slot === 'skills' ? 'active' : ''}" data-ts-slot="skills">
            <span class="ts-slot-lbl">SKILLS</span>
            <small>${skillsList.length}</small>
          </button>
        </div>

        <div class="ts-bar">
          <span class="ts-dot ${online ? 'on' : ''}"></span>
          <span class="ts-bar-txt">${state.loading ? 'Syncing…' : (online ? 'Public Server Online' : 'Server Offline')} · Drive ${driveReady ? '✓' : 'Off'}</span>
          <button type="button" class="tool-btn" data-ts="config">${state.showConfig ? 'CLOSE' : 'ACCESS'}</button>
        </div>

        ${state.showConfig ? `
          <div class="ts-cfg">
            <label class="ts-lbl" for="tsRepoIn">Tool Server Repository</label>
            <input id="tsRepoIn" type="text" value="${esc(repo)}" placeholder="owner/jarvis-tools-server" autocapitalize="none" spellcheck="false">
            <label class="ts-lbl" for="tsTokenIn" style="margin-top:10px">GitHub Token (optional)</label>
            <input id="tsTokenIn" type="password" value="${esc(token)}" placeholder="Only for higher rate limit" autocomplete="off" autocapitalize="none" spellcheck="false">
            <div class="tool-actions" style="margin:10px 0 0">
              <button type="button" class="tool-btn primary" data-ts="save-cfg">SAVE &amp; CONNECT</button>
            </div>
          </div>` : ''}

        ${state.error ? `<div class="ts-banner bad">${esc(state.error)}</div>` : (state.statusNote ? `<div class="ts-banner ok">${esc(state.statusNote)}</div>` : '')}

        ${bodyHtml}
      </div>`;
  },

  bind(rootEl, rerender, toast) {
    const wrap = rootEl?.querySelector('.ts-wrap');
    if (!wrap) return;
    wrap.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-ts-slot], [data-ts], [data-ts-dl], [data-ts-rm]');
      if (!btn) return;
      if (btn.dataset.tsSlot) {
        state.slot = btn.dataset.tsSlot;
        rerender();
        return;
      }
      const act = btn.dataset.ts;
      const dlId = btn.dataset.tsDl;
      const rmId = btn.dataset.tsRm;
      if (act === 'config') {
        state.showConfig = !state.showConfig;
        rerender();
      } else if (act === 'save-cfg') {
        const repoVal = wrap.querySelector('#tsRepoIn')?.value?.trim() || DEFAULT_REPO;
        const tokVal = wrap.querySelector('#tsTokenIn')?.value?.trim() || '';
        Store.saveSettings({ ghToolRepo: repoVal, ghToolToken: tokVal });
        await this.syncRegistry();
        if (!state.error) state.showConfig = false;
        rerender();
        if (toast) toast(state.error || 'Tool server connected.');
      } else if (dlId) {
        try {
          rerender();
          await this.downloadToDrive(dlId);
          rerender();
          if (toast) toast('Saved tool & data to Google Drive.');
        } catch (err) {
          if (toast) toast(err?.message || 'Download failed', 5000);
          rerender();
        }
      } else if (rmId) {
        this.removeInstalled(rmId);
        rerender();
        if (toast) toast('Removed from installed tool index.');
      }
    });
  }
};
