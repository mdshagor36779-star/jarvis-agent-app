/**
 * Core Agent Tool Engine for JARVIS.
 * Provides schema declarations for both Interactions API and Live WebSocket API,
 * plus deterministic client-side execution with live execution logging.
 */

import { Store, AGENT_MODES } from './store.js?v=2026-12-20-20';
import { Vault } from './vault.js?v=2026-12-20-20';
import { Drive } from './drive.js?v=2026-12-20-20';
import { ToolServer } from './tool-server.js?v=2026-12-20-20';

// Tells the app to back the vault up to the account after a change.
// Also mirrors to Google Drive (JARVIS STORAGE) when connected.
const notifyVault = (path, content) => {
  try { if (typeof window !== 'undefined') window.__jarvisVaultChanged?.(); } catch {}
  try {
    if (typeof window === 'undefined' || !Drive.connected()) return;
    if (path && typeof content === 'string') {
      const name = String(path).replace(/^\/+/, '').replace(/\//g, '__');
      Drive.ensureStructure().then((st) => {
        const folder = String(path).startsWith('/projects')
          ? (st.folders['Projects'] || st.root)
          : (st.folders['App Data'] || st.root);
        return Drive.upload(name, content, folder);
      }).catch(() => {});
    } else {
      // A structural change (mkdir/rename/delete/save_project) needs a full
      // re-mirror so Drive App Data / Projects never go stale.
      window.__jarvisMirrorDrive?.();
    }
  } catch {}
};

// Session cache for installed skill bundles (raw public / Drive) so repeated
// skill reads do not re-download the same JSON on every turn.
const _skillBundleCache = new Map();

async function localToolText(toolId, file) {
  if (ToolServer.storageMode?.() !== 'mobile') return null;
  const direct = await ToolServer.readLocalFile?.(toolId, file);
  if (direct !== null) return direct;
  const flat = String(file).replace(/^\/+/, '').replace(/\//g, '__');
  return await ToolServer.readLocalFile?.(toolId, flat);
}

function installedToolSpecs() {
  const out = [];
  try {
    const installed = ToolServer.getInstalled?.() || {};
    for (const t of Object.values(installed)) {
      if (t.status !== 'installed') continue;
      const d = t.aiDeclaration;
      if (!d || !d.name) continue;
      out.push({
        name: String(d.name).trim(),
        description: String(d.description || `Use installed tool ${t.name}`).trim(),
        parameters: d.parameters && typeof d.parameters === 'object'
          ? d.parameters
          : { type: 'object', properties: { request: { type: 'string', description: 'User request' } }, required: ['request'] },
      });
    }
  } catch {}
  return out;
}

const TOOL_SPECS = [
  {
    name: 'get_device_telemetry',
    description: 'Read live device status including battery percentage, charging state, network status, screen size, platform, and local time.',
    parameters: {
      type: 'object',
      properties: {},
    }
  },
  {
    name: 'manage_tasks',
    description: 'Create, list, toggle completion, or clear tasks in the user task queue.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'list', 'toggle', 'clear_completed'],
          description: 'Action to perform on the task queue.'
        },
        title: {
          type: 'string',
          description: 'Task title when action is add, or partial title to match when toggling.'
        },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description: 'Task priority when adding.'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'memory_store',
    description: 'Save, recall, or delete persistent facts or user preferences in JARVIS long-term memory.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['save', 'recall', 'delete'],
          description: 'Memory operation.'
        },
        key: {
          type: 'string',
          description: 'Short topic key, e.g. user_name, favorite_language, wifi_note.'
        },
        value: {
          type: 'string',
          description: 'Value to remember when action is save.'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'calculate',
    description: 'Evaluate a mathematical expression accurately (arithmetic, percentages, powers, sqrt, trig).',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description: 'Math expression to evaluate, e.g. "(1250 * 0.15) + 400" or "sqrt(144)".'
        }
      },
      required: ['expression']
    }
  },
  {
    name: 'set_timer',
    description: 'Set a countdown reminder or timer in seconds with a spoken and HUD alert when finished.',
    parameters: {
      type: 'object',
      properties: {
        seconds: {
          type: 'number',
          description: 'Duration in seconds (between 1 and 86400).'
        },
        label: {
          type: 'string',
          description: 'Short label for what the timer is for.'
        }
      },
      required: ['seconds', 'label']
    }
  },
  {
    name: 'get_current_time',
    description: 'Get the exact current date, day of week, and local time.',
    parameters: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'vault_file',
    description: 'Read, write, list, create folders, rename or delete files in JARVIS STORAGE (project data, notes, code, exports). Paths start with / like /projects/site/index.html.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'write', 'mkdir', 'rename', 'delete', 'usage'],
          description: 'File operation.'
        },
        path: { type: 'string', description: 'Absolute vault path, e.g. /projects/app/index.html or /notes/todo.txt.' },
        content: { type: 'string', description: 'File body when action is write.' },
        name: { type: 'string', description: 'New name when action is rename.' }
      },
      required: ['action']
    }
  },
  {
    name: 'save_project',
    description: 'Save a whole project (multiple files) into JARVIS STORAGE under /projects/<name>. Use after building a website, script, document or any file set.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Project/folder name.' },
        files: {
          type: 'object',
          description: 'Map of relative file name to file content, e.g. {"index.html":"…","style.css":"…"}.'
        }
      },
      required: ['name', 'files']
    }
  },
  {
    name: 'list_installed_tools',
    description: 'List tools/skill packs installed in JARVIS (from Tool Store). Use to see available skills before using them.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'read_tool_skill',
    description: 'Read a file from an installed JARVIS tool/skill pack in Google Drive (JARVIS STORAGE/Tools/<tool_id>/...). Use this to load manifest.json, skill-index.json, router-skill.md or a specific SKILL.md before applying a skill.',
    parameters: {
      type: 'object',
      properties: {
        tool_id: { type: 'string', description: 'Installed tool id, e.g. game-build-skill.' },
        file: { type: 'string', description: 'File name or path inside the tool folder, e.g. manifest.json, router-skill.md, skills/godot/SKILL.md.' }
      },
      required: ['tool_id', 'file']
    }
  },
  {
    name: 'switch_agent_mode',
    description: 'Switch JARVIS agent persona mode between assistant, coder, researcher, or planner.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['assistant', 'coder', 'researcher', 'planner'],
          description: 'Target agent mode.'
        }
      },
      required: ['mode']
    }
  }
];

export function getInteractionsTools(includeSearch = true) {
  const specs = [...TOOL_SPECS, ...installedToolSpecs()];
  const list = specs.map(t => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  if (includeSearch) {
    list.push({ type: 'google_search' });
  }
  return list;
}

export function getLiveTools(includeSearch = true) {
  const specs = [...TOOL_SPECS, ...installedToolSpecs()];
  const list = [
    {
      functionDeclarations: specs.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        behavior: 'NON_BLOCKING',
      }))
    }
  ];
  if (includeSearch) {
    list.push({ googleSearch: {} });
  }
  return list;
}

export function getGenerateContentTools(includeSearch = true) {
  const specs = [...TOOL_SPECS, ...installedToolSpecs()];
  const list = [
    {
      functionDeclarations: specs.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }))
    }
  ];
  if (includeSearch) {
    list.push({ googleSearch: {} });
  }
  return list;
}

function safeEvalMath(expr) {
  const cleaned = String(expr || '')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/\^/g, '**')
    .trim();
  if (!cleaned || cleaned.length > 160) throw new Error('Invalid expression length');
  // Allow only digits, operators, parens, whitespace, dots, commas, and known Math identifiers
  const stripped = cleaned.replace(/\b(sqrt|abs|round|floor|ceil|min|max|pow|sin|cos|tan|log|PI|E)\b/g, '');
  if (/[^0-9+\-*/%().,\s]/.test(stripped)) {
    throw new Error('Unsupported characters in math expression');
  }
  const fn = new Function(
    'sqrt', 'abs', 'round', 'floor', 'ceil', 'min', 'max', 'pow', 'sin', 'cos', 'tan', 'log', 'PI', 'E',
    '"use strict"; return (' + cleaned + ');'
  );
  const res = fn(
    Math.sqrt, Math.abs, Math.round, Math.floor, Math.ceil,
    Math.min, Math.max, Math.pow, Math.sin, Math.cos, Math.tan, Math.log,
    Math.PI, Math.E
  );
  if (typeof res !== 'number' || !Number.isFinite(res)) {
    throw new Error('Result is not a finite number');
  }
  return Number(res.toPrecision(12));
}

const activeTimers = [];

export async function executeTool(name, args = {}, hooks = {}) {
  const t0 = performance.now();
  const exec = Store.pushExec({
    type: 'tool',
    title: name,
    detail: Object.keys(args).length ? JSON.stringify(args) : '{}',
    status: 'running',
  });
  if (hooks.onLog) hooks.onLog('[CMD] RUNNING ' + name, 'dim');

  let result;
  let ok = true;
  try {
    switch (name) {
      case 'get_device_telemetry': {
        let battery = 'unavailable';
        let charging = null;
        if (navigator.getBattery) {
          try {
            const b = await navigator.getBattery();
            battery = Math.round(b.level * 100) + '%';
            charging = b.charging;
          } catch { /* ignore */ }
        }
        result = {
          online: navigator.onLine,
          battery,
          charging,
          platform: navigator.platform || 'unknown',
          cores: navigator.hardwareConcurrency || null,
          memoryGB: navigator.deviceMemory || null,
          screen: window.innerWidth + 'x' + window.innerHeight,
          language: navigator.language,
          localTime: new Date().toLocaleString(),
          activeMode: Store.getSettings().agentMode,
        };
        break;
      }

      case 'manage_tasks': {
        const action = args.action || 'list';
        if (action === 'add') {
          const title = String(args.title || '').trim();
          if (!title) throw new Error('Task title required');
          const task = Store.addTask(title, args.priority || 'normal');
          result = { added: task, totalOpen: Store.getTasks().filter(t => !t.done).length };
        } else if (action === 'toggle') {
          const q = String(args.title || '').toLowerCase();
          const target = Store.getTasks().find(t => t.title.toLowerCase().includes(q));
          if (!target) throw new Error('No matching task found');
          const updated = Store.toggleTask(target.id);
          result = { toggled: updated };
        } else if (action === 'clear_completed') {
          Store.clearCompletedTasks();
          result = { remaining: Store.getTasks().length };
        } else {
          result = { tasks: Store.getTasks().slice(0, 20) };
        }
        break;
      }

      case 'memory_store': {
        const action = args.action || 'recall';
        if (action === 'save') {
          if (!args.key || !args.value) throw new Error('key and value required');
          const entry = Store.saveMemory(args.key, args.value);
          result = { saved: entry };
        } else if (action === 'delete') {
          if (!args.key) throw new Error('key required');
          Store.deleteMemory(args.key);
          result = { deleted: args.key };
        } else {
          const all = Store.getMemories();
          if (args.key) {
            const q = String(args.key).toLowerCase();
            result = { matches: all.filter(m => m.key.toLowerCase().includes(q) || m.value.toLowerCase().includes(q)) };
          } else {
            result = { memories: all };
          }
        }
        break;
      }

      case 'calculate': {
        const val = safeEvalMath(args.expression);
        result = { expression: args.expression, value: val };
        break;
      }

      case 'set_timer': {
        const secs = Math.max(1, Math.min(86400, Number(args.seconds) || 10));
        const label = String(args.label || 'Timer').slice(0, 60);
        const fireAt = Date.now() + secs * 1000;
        const timerId = setTimeout(() => {
          if (hooks.onTimerDone) hooks.onTimerDone({ label, seconds: secs });
        }, secs * 1000);
        activeTimers.push({ id: timerId, label, fireAt });
        result = { scheduled: true, label, seconds: secs, firesAt: new Date(fireAt).toLocaleTimeString() };
        break;
      }

      case 'get_current_time': {
        const now = new Date();
        result = {
          iso: now.toISOString(),
          localString: now.toLocaleString(),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        };
        break;
      }

      case 'vault_file': {
        const action = String(args.action || 'list');
        const path = String(args.path || '/');
        if (action === 'list') result = { path, entries: Vault.list(path) };
        else if (action === 'read') {
          const f = Vault.read(path);
          result = f ? { path: f.path, text: f.text, updatedAt: f.updatedAt } : { error: 'File not found' };
        } else if (action === 'write') {
          const content = String(args.content ?? '');
          const res = Vault.write(path, content);
          result = res.ok ? { saved: res.path, size: res.size } : { error: res.error };
          if (res.ok) notifyVault(res.path, content);
        } else if (action === 'mkdir') result = Vault.mkdir(path);
        else if (action === 'rename') result = Vault.rename(path, args.name);
        else if (action === 'delete') result = Vault.remove(path);
        else if (action === 'usage') result = Vault.usage();
        else throw new Error('Unknown vault action: ' + action);
        if (action !== 'list' && action !== 'read' && action !== 'usage' && action !== 'write') notifyVault();
        break;
      }

      case 'save_project': {
        const name = String(args.name || '').trim();
        if (!name) throw new Error('Project name required');
        let files = args.files;
        if (typeof files === 'string') {
          try { files = JSON.parse(files); } catch { throw new Error('files must be an object of name → content'); }
        }
        if (!files || typeof files !== 'object') throw new Error('files object required');
        result = Vault.saveProject(name, files);
        notifyVault();
        break;
      }

      case 'switch_agent_mode': {
        const mode = String(args.mode || 'assistant');
        if (!AGENT_MODES[mode]) throw new Error('Unknown mode: ' + mode);
        Store.updateSettings({ agentMode: mode });
        result = { activeMode: mode, label: AGENT_MODES[mode].label };
        break;
      }

      case 'list_installed_tools': {
        const installed = Object.values(ToolServer.getInstalled?.() || {}).map(t => ({
          id: t.id, name: t.name, version: t.version, status: t.status,
          skillCount: t.skillCount || (t.skills || []).length,
          driveFolderPath: t.driveFolderPath,
          entry: t.entry || 'manifest.json',
          skills: (Array.isArray(t.skills) ? t.skills : []).slice(0, 200).map(s => typeof s === 'string' ? s : ({ name: s.name, description: s.description || '' })),
        }));
        result = { installed };
        break;
      }

      case 'read_tool_skill': {
        const toolId = String(args.tool_id || '').trim();
        const file = String(args.file || '').trim().replace(/^\/+/, '');
        if (!toolId || !file) throw new Error('tool_id and file are required');
        const wanted = file.toLowerCase();
        const rawBase = 'https://raw.githubusercontent.com/mdshagor36779-star/jarvis-tools-server/main/tools/' + encodeURIComponent(toolId) + '/';

        // 0) Mobile Storage: read the file saved locally at install time.
        const localFile = await localToolText(toolId, file);
        if (localFile !== null && /\.(json|md|txt|js|html|css|xml|ya?ml)$/i.test(wanted)) {
          result = { tool_id: toolId, file, source: 'mobile_storage', text: String(localFile).slice(0, 120000) };
          break;
        }

        // 1) Known single files (manifest/index/router/bundle) come straight from public raw.
        const single = ['manifest.json', 'skill-index.json', 'router-skill.md', 'skills-bundle.json', 'upstream-license', 'upstream-notice'];
        if (single.includes(wanted)) {
          const name = wanted === 'upstream-license' ? 'UPSTREAM-LICENSE' : wanted === 'upstream-notice' ? 'UPSTREAM-NOTICE' : wanted;
          try {
            const res = await fetch(rawBase + name, { cache: 'no-store' });
            if (res.ok) { result = { tool_id: toolId, file: name, source: 'public_raw', text: String(await res.text() || '').slice(0, 120000) }; break; }
          } catch {}
        }

        // 2) A specific SKILL.md: load the bundle from installed Drive first, else public raw.
        const isSkillRequest = wanted.endsWith('skill.md') || wanted.endsWith('.md') || !wanted.includes('.');
        if (isSkillRequest) {
          let bundle = null;
          let source = '';
          const localBundle = await localToolText(toolId, 'skills-bundle.json');
          if (localBundle) {
            try { bundle = JSON.parse(localBundle); source = 'mobile_bundle'; } catch {}
          }
          try {
            if (!bundle && Drive.connected()) {
              const folderId = await Drive.ensureSubfolder(`Tools/${toolId}`); // returns ID string
              const items = await Drive.list(folderId, { force: false }) || [];
              const bf = items.find(x => !x.dir && x.name.toLowerCase() === 'skills-bundle.json');
              if (bf) {
                const txt = await Drive.readText(bf.id);
                bundle = JSON.parse(txt || '{}');
                source = 'drive_bundle';
              }
            }
          } catch {}
          if (!bundle && _skillBundleCache.has(toolId)) { bundle = _skillBundleCache.get(toolId); source = 'session_cache'; }
          if (!bundle) {
            try {
              const res = await fetch(rawBase + 'skills-bundle.json', { cache: 'no-store' });
              if (res.ok) {
                bundle = await res.json();
                _skillBundleCache.set(toolId, bundle);
                source = 'public_raw_bundle';
              }
            } catch {}
          }
          if (bundle && bundle.files && typeof bundle.files === 'object') {
            const keys = Object.keys(bundle.files);
            // Match by full path, trailing path, folder name, or bare skill name.
            const bare = wanted.replace(/^.*\//, '').replace(/skill\.md$/, '').replace(/\.md$/, '').trim();
            const key = keys.find(k => k.toLowerCase() === wanted)
              || keys.find(k => k.toLowerCase().endsWith('/' + wanted))
              || keys.find(k => k.toLowerCase().includes('/' + bare + '/'))
              || keys.find(k => k.toLowerCase().includes(bare))
              || keys.find(k => k.toLowerCase() === 'router/skill.md');
            if (key) { result = { tool_id: toolId, file: key, source, text: String(bundle.files[key] || '').slice(0, 120000) }; break; }
            result = { tool_id: toolId, source, error: `Skill not found: ${file}.`, available: keys.slice(0, 120) };
            break;
          }
        }

        // 3) Plain file inside the installed tool folder.
        if (localFile !== null) {
          result = { tool_id: toolId, file, source: 'mobile_storage', path: `Mobile Storage/Tools/${toolId}/${file}`, text: String(localFile).slice(0, 120000) };
          break;
        }
        if (!Drive.connected()) throw new Error('Google Drive is not connected. Connect JARVIS STORAGE first.');
        let folderId = await Drive.ensureSubfolder(`Tools/${toolId}`);
        const parts = file.split('/').filter(Boolean).slice(0, -1);
        for (const seg of parts) {
          const list = await Drive.list(folderId, { force: false }) || [];
          const next = list.find(x => x.dir && x.name.toLowerCase() === seg.toLowerCase());
          if (!next) throw new Error(`Folder not found: ${seg}`);
          folderId = next.id;
        }
        const leaf = parts.length ? file.split('/').filter(Boolean).slice(-1)[0] : file;
        const items = await Drive.list(folderId, { force: false }) || [];
        const found = items.find(x => !x.dir && x.name.toLowerCase() === leaf.toLowerCase())
          || items.find(x => !x.dir && x.name.toLowerCase().includes(leaf.toLowerCase()));
        if (!found) throw new Error(`File not found: ${file}. Available: ${items.filter(x => !x.dir).slice(0, 30).map(x => x.name).join(', ')}`);
        const text = await Drive.readText(found.id);
        result = { tool_id: toolId, file: found.name, source: 'drive', path: `JARVIS STORAGE/Tools/${toolId}/${file}`, text: String(text || '').slice(0, 120000) };
        break;
      }

      default: {
        // Installed tools register their own aiDeclaration (e.g. game_build_skill).
        const installedSpec = installedToolSpecs().find(s => s.name === name);
        if (installedSpec) {
          const toolId = Object.values(ToolServer.getInstalled?.() || {}).find(t => t.aiDeclaration?.name === name && t.status === 'installed')?.id;
          if (!toolId) throw new Error(`Tool ${name} is not installed.`);
          const request = String(args.request || args.task || args.query || JSON.stringify(args)).trim();
          const res = await executeTool('read_tool_skill', { tool_id: toolId, file: args.skill || args.engine || 'router-skill.md' }, hooks);
          const routerText = res?.text || '';
          const skillName = args.skill || '';
          let skillText = '';
          if (skillName) {
            const sr = await executeTool('read_tool_skill', { tool_id: toolId, file: skillName }, hooks);
            skillText = sr?.text || '';
          }
          result = {
            tool: name,
            toolId,
            request,
            engine: args.engine || null,
            skill: skillName || null,
            source: res?.source || null,
            instructions: routerText.slice(0, 18000),
            skillInstructions: skillText.slice(0, 18000),
            note: 'Apply these installed skill instructions to the user request. If a more specific skill is needed, call read_tool_skill with its name.',
          };
          break;
        }
        throw new Error('Unknown tool: ' + name);
      }
    }
  } catch (err) {
    ok = false;
    result = { error: err.message || String(err) };
  }

  const ms = Math.round(performance.now() - t0);
  Store.updateExec(exec.id, {
    status: ok ? 'ok' : 'err',
    ms,
    result: JSON.stringify(result).slice(0, 140),
  });
  if (hooks.onLog) hooks.onLog(`[CMD] ${ok ? 'OK' : 'ERR'} ${name} (${ms}ms)`, ok ? 'ok' : 'err');
  return result;
}
