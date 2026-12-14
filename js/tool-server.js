/**
 * JARVIS Private GitHub Tool Server Client & Google Drive Delivery UI.
 * Keeps tool packages empty by default until the owner publishes tools to
 * the private repo (mdshagor36779-star/jarvis-tools-server). Downloads
 * heavy tool files & weights straight into Google Drive (JARVIS STORAGE/Tools)
 * instead of phone storage.
 */
import { Store } from './store.js?v=2026-12-14-12';
import { Drive } from './drive.js?v=2026-12-14-12';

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
  if (!token) throw new Error('Private GitHub token needed for private repo access.');
  const cleanPath = String(path || '').replace(/^\/+/, '');
  const url = `https://api.github.com/repos/${repo}/contents/${cleanPath}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    throw new Error(`Private server access failed (HTTP ${res.status}). Check your GitHub Token.`);
  }
  if (!res.ok) throw new Error(`Server error (HTTP ${res.status})`);
  if (asBytes) return new Uint8Array(await res.arrayBuffer());
  return res.text();
}

export const ToolServer = {
  repoUrl() {
    return `https://github.com/${cfg().repo}`;
  },

  async syncRegistry() {
    const { token } = cfg();
    if (!token) {
      state.error = '';
      state.statusNote = 'Add your private GitHub Token once to link your private server.';
      state.showConfig = true;
      return state.registry;
    }
    state.loading = true;
    state.error = '';
    state.statusNote = 'Connecting to private GitHub server…';
    try {
      const txt = await fetchRepoFile('registry.json', false);
      const data = JSON.parse(txt);
      state.registry = data;
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch {}
      const count = Array.isArray(data.tools) ? data.tools.length : 0;
      state.statusNote = count ? `Synced · ${count} tool(s) available` : 'Online · Private server connected (0 tools yet)';
      return data;
    } catch (e) {
      state.error = e?.message || 'Could not reach private tool server.';
      state.statusNote = '';
      return null;
    } finally {
      state.loading = false;
    }
  },

  async downloadToDrive(toolId) {
    const tools = Array.isArray(state.registry?.tools) ? state.registry.tools : [];
    const tool = tools.find(t => t.id === toolId);
    if (!tool) throw new Error('Tool not found in server registry.');
    if (!Drive.connected()) throw new Error('Connect Google Drive in STORAGE first so tool files stay off your phone.');

    state.downloadingId = toolId;
    try {
      const folderId = await Drive.ensureSubfolder(`Tools/${tool.id}`);
      const targetFiles = Array.isArray(tool.files) ? tool.files : [];
      const savedNames = [];
      for (const f of targetFiles) {
        let bytes;
        if (f.releaseAssetUrl) {
          const { token } = cfg();
          const r = await fetch(f.releaseAssetUrl, {
            headers: token ? { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' } : {},
          });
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
        name: tool.name,
        version: tool.version || '1.0.0',
        storage: 'google_drive',
        files: savedNames,
        installedAt: Date.now(),
      };
      saveInstalled();
      state.statusNote = `${tool.name} saved to Google Drive (0 MB used on phone).`;
      return state.installed[tool.id];
    } finally {
      state.downloadingId = '';
    }
  },

  renderHtml() {
    const { repo, token } = cfg();
    const online = !!token && !state.error && !!state.registry;
    const driveReady = Drive.connected();
    const tools = Array.isArray(state.registry?.tools) ? state.registry.tools : [];
    const clsBadge = online ? 'ok' : (token ? 'warn' : '');
    const badgeTxt = state.loading ? 'SYNCING…' : (online ? 'PRIVATE · ONLINE' : (token ? 'CHECK ACCESS' : 'PRIVATE · LOCKED'));

    const cardsHtml = tools.length
      ? `<div class="ts-list">${tools.map(t => {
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
                <small>${esc(t.description || 'Ready for JARVIS AI')} · ${fmtSize(t.sizeBytes)}</small>
              </div>
              <button type="button" class="tool-btn ${inst ? '' : 'primary'}" data-ts-dl="${esc(t.id)}" ${busy ? 'disabled' : ''}>
                ${busy ? 'SAVING…' : (inst ? 'ON DRIVE ✓' : 'DOWNLOAD')}
              </button>
            </div>`;
        }).join('')}</div>`
      : `
        <div class="ts-empty">
          <div class="ts-empty-ico">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M12 22V12M21 7l-9 5M3 7l9 5"/></svg>
          </div>
          <h3>PRIVATE SERVER READY · 0 TOOLS</h3>
          <p>Your private tool repository is empty as requested. Whenever you publish tools &amp; weights to <b>${esc(repo)}</b>, they appear here with app icons and download directly into your <b>Google Drive</b> without filling phone storage.</p>
          <div class="ts-preview-ghost" aria-hidden="true">
            <div class="ts-logo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M9 12h6M12 9v6"/></svg></div>
            <div class="ts-meta"><b>Future Tool Slot</b><small>Downloads directly to JARVIS STORAGE / Tools</small></div>
            <span class="ts-ghost-pill">DRIVE</span>
          </div>
        </div>`;

    return `
      <div class="ts-wrap">
        <div class="ts-hero">
          <div class="ts-hero-top">
            <div class="ts-hero-ico">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            </div>
            <div class="ts-hero-meta">
              <b>JARVIS TOOL SERVER</b>
              <small>${esc(repo)}</small>
            </div>
            <span class="ts-badge ${clsBadge}">${badgeTxt}</span>
          </div>
          <div class="ts-stats">
            <div class="ts-stat"><span>ACCESS</span><b>Owner &amp; AI Only</b></div>
            <div class="ts-stat"><span>STORAGE</span><b>${driveReady ? 'Google Drive ✓' : 'Google Drive (Link Pending)'}</b></div>
            <div class="ts-stat"><span>TOOLS</span><b>${tools.length} Ready</b></div>
          </div>
          <div class="tool-actions" style="margin:12px 0 0">
            <button type="button" class="tool-btn primary" data-ts="sync">${state.loading ? 'SYNCING…' : 'SYNC SERVER'}</button>
            <button type="button" class="tool-btn" data-ts="config">${state.showConfig ? 'HIDE ACCESS' : 'SERVER ACCESS'}</button>
            <button type="button" class="tool-btn" data-ts="open-repo">OPEN REPO</button>
          </div>
        </div>

        ${state.showConfig ? `
          <div class="ts-cfg">
            <label class="ts-lbl" for="tsRepoIn">Private GitHub Repository</label>
            <input id="tsRepoIn" type="text" value="${esc(repo)}" placeholder="owner/jarvis-tools-server" autocapitalize="none" spellcheck="false">
            <label class="ts-lbl" for="tsTokenIn" style="margin-top:10px">Private GitHub Token (Owner &amp; AI Access)</label>
            <input id="tsTokenIn" type="password" value="${esc(token)}" placeholder="ghp_... or github_pat_..." autocomplete="off" autocapitalize="none" spellcheck="false">
            <div class="tool-actions" style="margin:10px 0 0">
              <button type="button" class="tool-btn primary" data-ts="save-cfg">SAVE &amp; CONNECT</button>
            </div>
            <div class="tool-note">Stored privately in your Firebase account settings—never published in the app repo.</div>
          </div>` : ''}

        ${state.error ? `<div class="ts-banner bad">${esc(state.error)}</div>` : (state.statusNote ? `<div class="ts-banner ok">${esc(state.statusNote)}</div>` : '')}

        ${cardsHtml}
      </div>`;
  },

  bind(rootEl, rerender, toast) {
    if (!rootEl) return;
    rootEl.onclick = async (e) => {
      const btn = e.target.closest('[data-ts], [data-ts-dl]');
      if (!btn) return;
      const act = btn.dataset.ts;
      const dlId = btn.dataset.tsDl;
      if (act === 'config') {
        state.showConfig = !state.showConfig;
        rerender();
      } else if (act === 'save-cfg') {
        const repoVal = rootEl.querySelector('#tsRepoIn')?.value?.trim() || DEFAULT_REPO;
        const tokVal = rootEl.querySelector('#tsTokenIn')?.value?.trim() || '';
        Store.saveSettings({ ghToolRepo: repoVal, ghToolToken: tokVal });
        await this.syncRegistry();
        if (!state.error) state.showConfig = false;
        rerender();
        if (toast) toast(state.error || 'Private tool server connected.');
      } else if (act === 'sync') {
        await this.syncRegistry();
        rerender();
      } else if (act === 'open-repo') {
        const u = this.repoUrl();
        if (window.JarvisNative?.openExternal) window.JarvisNative.openExternal(u);
        else window.open(u, '_blank', 'noopener');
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
      }
    };
  }
};
