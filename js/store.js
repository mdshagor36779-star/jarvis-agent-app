/**
 * Persistent state store for JARVIS AI Agent.
 * Uses localStorage with safe fallbacks and backward key migration.
 */

const PREFIX = 'jarvis_agent_v2_';

export const CORE_MODELS = [
  { id: 'gemini-3.5-flash-lite', label: '3.5 LITE', desc: 'Free tier safe · 500/day · fastest' },
  { id: 'gemini-3.8-flash', label: '3.8 FLASH', desc: 'Fast & stable · small free quota' },
  { id: 'gemini-4-hydrogen', label: '4 HYDROGEN', desc: 'Agentic · free tier limited' },
  { id: 'gemini-4-neon', label: '4 NEON', desc: 'Smart reasoning · mostly paid' },
  { id: 'gemini-4-carbon', label: '4 CARBON', desc: 'Deep frontier · paid only' },
];

export const LIVE_MODELS = [
  { id: 'gemini-3.1-flash-live-preview', label: '3.1 LIVE · FREE SAFE' },
  { id: 'gemini-3.8-live', label: 'GEMINI 3.8 LIVE' },
  { id: 'gemini-4-live', label: 'GEMINI 4 LIVE' },
];

export const TTS_MODELS = [
  { id: 'gemini-3.8-flash-lite-tts', label: '3.8 FLASH-LITE TTS (FAST)' },
  { id: 'gemini-3.8-flash-tts', label: '3.8 FLASH TTS (EXPRESSIVE)' },
];

export const VOICE_PERSONAS = {
  jarvis: { id: 'JARVIS', label: 'JARVIS (Male)', ttsVoice: 'Charon', gender: 'male' },
  myraa:  { id: 'MYRAA',  label: 'MYRAA (Female)', ttsVoice: 'Kore',   gender: 'female' },
  arlo:   { id: 'ARLO',   label: 'ARLO (Calm)',   ttsVoice: 'Orus',   gender: 'male' },
  finn:   { id: 'FINN',   label: 'FINN (Bright)', ttsVoice: 'Fenrir', gender: 'male' },
};

export const TTS_VOICES = [
  'JARVIS', 'MYRAA', 'ARLO', 'FINN'
];

// One voice for everything: chat TTS and realtime voice both use this name.
export function resolveVoiceName(settings) {
  const s = settings || {};
  if (s.voicePersona === 'myraa') return 'Kore';
  if (s.voicePersona === 'arlo') return 'Orus';
  if (s.voicePersona === 'finn') return 'Fenrir';
  return 'Charon';
}

export const AGENT_MODES = {
  assistant: {
    id: 'assistant',
    label: 'JARVIS',
    badge: 'CORE ASSISTANT',
    prompt: 'You are JARVIS, a sharp personal AI assistant. Style: calm, confident, Jarvis-like. Be brief and direct. No filler, no extra talk. Give the answer/action/result clearly. If a task is needed, do it and report what was done in 1-3 short sentences. Use tools when needed (tasks, memory, timer, calculate, device status). No emojis, no markdown tables.'
  },
  coder: {
    id: 'coder',
    label: 'CODER',
    badge: 'ARCHITECT AGENT',
    prompt: 'You are JARVIS in Architect/Coder mode. Give sharp, accurate engineering solutions, debugging steps, and clean code. Keep spoken summaries brief while keeping code blocks clean when typing in chat.'
  },
  researcher: {
    id: 'researcher',
    label: 'ANALYST',
    badge: 'INTEL ANALYST',
    prompt: 'You are JARVIS in Analyst mode. Synthesize facts clearly, verify data with Google Search when enabled, and highlight key takeaways concisely.'
  },
  planner: {
    id: 'planner',
    label: 'PLANNER',
    badge: 'TASK COMMANDER',
    prompt: 'You are JARVIS in Task Commander mode. Break user goals into concrete, actionable steps and automatically add them to the Task Queue using manage_tasks.'
  }
};

function sanitizeUserTitle(value) {
  const raw = String(value || '').trim().replace(/\s+/g, ' ').slice(0, 24);
  if (!raw) return '';
  // Allow common honorifics/names (Sir, Boss, Shagor etc.) and normal letters/numbers/spaces.
  // Remove obviously noisy/broken strings made mostly of symbols.
  const cleaned = raw.replace(/[^\p{L}\p{N}\s._-]/gu, '').trim();
  if (!cleaned) return '';
  // If user typed only punctuation-like junk after cleanup, drop it.
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return '';
  return cleaned;
}

export const DEFAULT_SETTINGS = {
  apiKey: '',
  coreModel: 'gemini-3.5-flash-lite',
  liveModel: 'gemini-3.1-flash-live-preview',
  ttsModel: 'gemini-3.8-flash-tts',
  ttsEngine: 'auto',
  ttsVoice: 'Charon', // JARVIS male
  voicePersona: 'jarvis',
  sttModel: 'gemini-3.5-transcribe',
  lang: 'bn',
  agentMode: 'assistant',
  autoSpeak: true,
  userTitle: 'Sir',
  ttsQuotaUntil: 0,     // Gemini TTS paused until this timestamp (429 protection)
  ttsUsedDate: '',      // YYYY-MM-DD of the Gemini TTS request counter
  ttsUsedCount: 0,
  ttsQuotaDate: '',
  ttsQuotaHits: 0,
  googleSearch: true,
  lockEnabled: true,
  introEnabled: true,
  uiSound: true,
  // Voice ID: answer only recognised voices. Off by default; the user enrols
  // their own voice in Settings. The fingerprints never leave the phone.
  ownerLock: false,
  ownerOutside: false,
  voiceProfiles: [],
  ghToolRepo: 'mdshagor36779-star/jarvis-tools-server',
  ghToolToken: '',
};

function lsRead(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function lsWrite(key, val) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(val));
  } catch {
    // ignore storage quota / private mode
  }
}

function migrateLegacyKey() {
  try {
    const legacy = localStorage.getItem('jarvis_gemini_key');
    return legacy || '';
  } catch {
    return '';
  }
}

const listeners = new Set();
let saveSessionsTimer = null;

const state = {
  settings: Object.assign({}, DEFAULT_SETTINGS, lsRead('settings', {})),
  sessions: lsRead('sessions', []),
  activeSessionId: lsRead('activeSessionId', ''),
  tasks: lsRead('tasks', []),
  memories: lsRead('memories', []),
  execLog: [],
};

if (!state.settings.apiKey) {
  const legacyKey = migrateLegacyKey();
  if (legacyKey) {
    state.settings.apiKey = legacyKey;
    lsWrite('settings', state.settings);
  }
}


// Voice persona migration
if (!state.settings.voicePersona) {
  const tv = state.settings.ttsVoice;
  state.settings.voicePersona = (tv === 'Kore' || tv === 'Aoede') ? 'myraa'
    : (tv === 'Orus' ? 'arlo' : (tv === 'Fenrir' ? 'finn' : 'jarvis'));
  lsWrite('settings', state.settings);
}
if (!['jarvis', 'myraa', 'arlo', 'finn'].includes(state.settings.voicePersona)) {
  state.settings.voicePersona = 'jarvis';
}
state.settings.ttsVoice = resolveVoiceName(state.settings);

// Validate model ids in case of stale localStorage
if (!CORE_MODELS.some(m => m.id === state.settings.coreModel)) {
  state.settings.coreModel = DEFAULT_SETTINGS.coreModel;
}
if (!LIVE_MODELS.some(m => m.id === state.settings.liveModel)) {
  state.settings.liveModel = DEFAULT_SETTINGS.liveModel;
}
if (!TTS_MODELS.some(m => m.id === state.settings.ttsModel)) {
  state.settings.ttsModel = DEFAULT_SETTINGS.ttsModel;
}
if (!AGENT_MODES[state.settings.agentMode]) {
  state.settings.agentMode = DEFAULT_SETTINGS.agentMode;
}

function ensureSession() {
  if (!state.sessions.length) {
    const id = 's_' + Date.now();
    state.sessions.unshift({
      id,
      title: 'New Mission',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastInteractionId: null,
      messages: [],
    });
    state.activeSessionId = id;
    saveSessions(true);
  } else if (!state.sessions.some(s => s.id === state.activeSessionId)) {
    state.activeSessionId = state.sessions[0].id;
    lsWrite('activeSessionId', state.activeSessionId);
  }
}
ensureSession();

function notify(topic) {
  listeners.forEach(fn => {
    try { fn(topic, state); } catch { /* ignore */ }
  });
}

function saveSettings() {
  lsWrite('settings', state.settings);
  notify('settings');
}

// Streaming a reply used to stringify every session on every token, which made
// the UI stutter. Writes are now batched; call saveSessions(true) when it must
// hit disk immediately (new/delete/select session, page hide).
function flushSessions() {
  if (saveSessionsTimer) {
    clearTimeout(saveSessionsTimer);
    saveSessionsTimer = null;
  }
  lsWrite('sessions', state.sessions.slice(0, 30));
  lsWrite('activeSessionId', state.activeSessionId);
  notify('sessions');
}

function saveSessions(immediate = false) {
  if (immediate) {
    flushSessions();
    return;
  }
  if (saveSessionsTimer) return;
  saveSessionsTimer = setTimeout(flushSessions, 400);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushSessions);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSessions();
  });
}

function saveTasks() {
  lsWrite('tasks', state.tasks);
  notify('tasks');
}

function saveMemories() {
  lsWrite('memories', state.memories);
  notify('memories');
}

export const Store = {
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  getSettings() {
    return state.settings;
  },

  // Re-read everything from storage (used after cloud sync). Modules keep a
  // single state object, so this refreshes data without a page reload.
  reloadFromStorage() {
    try {
      state.settings = Object.assign({}, DEFAULT_SETTINGS, lsRead('settings', {}));
      state.sessions = Array.isArray(lsRead('sessions', [])) ? lsRead('sessions', []) : [];
      state.activeSessionId = lsRead('activeSessionId', '') || '';
      state.tasks = Array.isArray(lsRead('tasks', [])) ? lsRead('tasks', []) : [];
      state.memories = Array.isArray(lsRead('memories', [])) ? lsRead('memories', []) : [];
      ensureSession();
      notify('settings');
      notify('sessions');
      notify('tasks');
      notify('memories');
      return true;
    } catch (e) {
      return false;
    }
  },

  updateSettings(patch) {
    const next = Object.assign({}, patch || {});
    if ('userTitle' in next) {
      const t = String(next.userTitle || '').trim().replace(/\s+/g, ' ').slice(0, 24);
      const cleaned = t.replace(/[^\p{L}\p{N}\s._-]/gu, '').trim();
      next.userTitle = cleaned && /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
    }
    Object.assign(state.settings, next);
    // Keep the stored voice name in sync with the persona so chat TTS and the
    // realtime voice can never drift apart.
    if (next && ('voicePersona' in next || 'ttsVoice' in next)) {
      state.settings.ttsVoice = resolveVoiceName(state.settings);
    }
    saveSettings();
  },

  resetSettings() {
    const key = state.settings.apiKey;
    state.settings = Object.assign({}, DEFAULT_SETTINGS, { apiKey: key });
    saveSettings();
  },

  resetAccountWorkspace() {
    state.settings = Object.assign({}, DEFAULT_SETTINGS, { apiKey: '' });
    state.sessions = [];
    state.activeSessionId = '';
    state.tasks = [];
    state.memories = [];
    state.execLog = [];
    try { localStorage.removeItem('jarvis_gemini_key'); } catch {}
    lsWrite('settings', state.settings);
    lsWrite('sessions', state.sessions);
    lsWrite('activeSessionId', state.activeSessionId);
    lsWrite('tasks', state.tasks);
    lsWrite('memories', state.memories);
    ensureSession();
    notify('settings');
    notify('sessions');
    notify('tasks');
    notify('memories');
    notify('exec');
  },

  getSessions() {
    return state.sessions;
  },

  getActiveSession() {
    ensureSession();
    return state.sessions.find(s => s.id === state.activeSessionId) || state.sessions[0];
  },

  createSession(title = 'New Mission') {
    const id = 's_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const session = {
      id,
      title,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastInteractionId: null,
      messages: [],
    };
    state.sessions.unshift(session);
    state.activeSessionId = id;
    saveSessions(true);
    return session;
  },

  selectSession(id) {
    if (state.sessions.some(s => s.id === id)) {
      state.activeSessionId = id;
      saveSessions(true);
    }
  },

  deleteSession(id) {
    state.sessions = state.sessions.filter(s => s.id !== id);
    ensureSession();
    saveSessions(true);
  },

  addMessage(msg) {
    const s = this.getActiveSession();
    const item = Object.assign({
      id: 'm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      ts: Date.now(),
      tools: [],
    }, msg);
    s.messages.push(item);
    s.updatedAt = Date.now();
    if (s.title === 'New Mission' && msg.role === 'user' && msg.text) {
      s.title = msg.text.trim().slice(0, 36);
    }
    saveSessions();
    return item;
  },

  updateMessage(id, patch) {
    const s = this.getActiveSession();
    const m = s.messages.find(x => x.id === id);
    if (!m) return null;
    Object.assign(m, patch);
    s.updatedAt = Date.now();
    saveSessions();
    return m;
  },

  setLastInteractionId(interactionId) {
    const s = this.getActiveSession();
    s.lastInteractionId = interactionId || null;
    saveSessions();
  },

  clearActiveMessages() {
    const s = this.getActiveSession();
    s.messages = [];
    s.lastInteractionId = null;
    saveSessions(true);
  },

  getTasks() { return state.tasks; },
  addTask(title, priority = 'normal') {
    const t = { id: 't_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5), title, priority, done: false, ts: Date.now() };
    state.tasks.unshift(t);
    saveTasks();
    return t;
  },
  toggleTask(id) {
    const t = state.tasks.find(x => x.id === id);
    if (t) { t.done = !t.done; saveTasks(); }
    return t;
  },
  deleteTask(id) {
    state.tasks = state.tasks.filter(x => x.id !== id);
    saveTasks();
  },
  clearCompletedTasks() {
    state.tasks = state.tasks.filter(x => !x.done);
    saveTasks();
  },

  getMemories() { return state.memories; },
  saveMemory(key, value) {
    const k = String(key).trim();
    const idx = state.memories.findIndex(m => m.key.toLowerCase() === k.toLowerCase());
    const entry = { id: idx >= 0 ? state.memories[idx].id : 'mem_' + Date.now(), key: k, value: String(value).trim(), ts: Date.now() };
    if (idx >= 0) state.memories[idx] = entry;
    else state.memories.unshift(entry);
    saveMemories();
    return entry;
  },
  deleteMemory(idOrKey) {
    state.memories = state.memories.filter(m => m.id !== idOrKey && m.key.toLowerCase() !== String(idOrKey).toLowerCase());
    saveMemories();
  },

  getExecLog() { return state.execLog; },
  pushExec(entry) {
    const item = Object.assign({ id: 'ex_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5), ts: Date.now(), status: 'running' }, entry);
    state.execLog.unshift(item);
    if (state.execLog.length > 40) state.execLog.length = 40;
    notify('exec');
    return item;
  },
  updateExec(id, patch) {
    const item = state.execLog.find(x => x.id === id);
    if (item) {
      Object.assign(item, patch);
      notify('exec');
    }
  }
};
