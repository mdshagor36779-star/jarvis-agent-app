/**
 * Gemini Core Agent Engine:
 * - Streaming Interactions API (/v1beta/interactions) with automatic fallback to
 *   :streamGenerateContent when a key/model rejects Interactions parameters
 * - Full multi-turn autonomous tool execution loop
 * - Sentence-chunked streaming Gemini TTS (gemini-3.8-flash-lite-tts / gemini-3.8-flash-tts)
 * - Gemini STT (gemini-3.5-transcribe with inline audio)
 */

import { Store, AGENT_MODES, resolveVoiceName } from './store.js?v=2026-12-20-22';
import { AudioEngine } from './audio.js?v=2026-12-20-22';
import { getInteractionsTools, getGenerateContentTools, executeTool } from './tools.js?v=2026-12-20-22';
import { ToolServer } from './tool-server.js?v=2026-12-20-22';

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const MODELS_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const REQUEST_TIMEOUT_MS = 30000;
const PROBE_TIMEOUT_MS = 12000;

/**
 * Free-tier safe models, most reliable first. A key can answer 429 on a model
 * that has a tiny/zero free allocation (e.g. the 4-series and Pro models), so
 * when that happens we quietly move to the next model in this list instead of
 * telling the user "quota finished" while other models still work.
 */
export const FREE_TIER_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-flash-latest',
];

// Paid-tier models can hang for the full 30s on a free key before rotating.
// Give any non-free model a shorter connect window so chat does not feel frozen.
function connectTimeoutFor(model) {
  return FREE_TIER_MODELS.includes(model) ? REQUEST_TIMEOUT_MS : 8000;
}

let useGenerateContentFallback = true; // faster, more reliable for chat
// Some free-tier keys have no quota at all for Google Search grounding
// ("limit: 0"), and every grounded request fails with 429 even though the same
// model answers fine without tools. Remember that for the session.
let searchGroundingBlocked = false;

export function cleanApiKey(raw) {
  return String(raw || '').replace(/[\s"']+/g, '').trim();
}

function isAbortLike(err) {
  // Only a user cancel (or a real abort) should stop the turn. A request
  // timeout must instead move on to the next model/engine.
  return err && err.name === 'AbortError';
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const ext = options.signal;
  let timedOut = false;

  const onExtAbort = () => ctrl.abort();
  if (ext) {
    if (ext.aborted) ctrl.abort();
    else ext.addEventListener('abort', onExtAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  try {
    return await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
  } catch (err) {
    if (timedOut) {
      throw Object.assign(new Error(`Gemini API did not answer within ${Math.round(timeoutMs / 1000)}s.`), {
        name: 'TimeoutError',
        status: 0,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (ext) ext.removeEventListener('abort', onExtAbort);
  }
}

/* ===== MODEL DISCOVERY (what this API key can actually use) ===== */
let modelCache = { key: '', at: 0, models: null };

export async function listModels(force = false) {
  const key = cleanApiKey(Store.getSettings().apiKey);
  if (!key) return [];
  if (!force && modelCache.key === key && modelCache.models && Date.now() - modelCache.at < 10 * 60 * 1000) {
    return modelCache.models;
  }
  const res = await fetchWithTimeout(`${MODELS_BASE}?pageSize=200`, {
    headers: { 'x-goog-api-key': key },
  }, PROBE_TIMEOUT_MS);
  const json = await res.json();
  const models = (json.models || [])
    .map(m => ({
      id: String(m.name || '').replace(/^models\//, ''),
      methods: m.supportedGenerationMethods || [],
      displayName: m.displayName || '',
    }))
    .filter(m => m.id);
  modelCache = { key, at: Date.now(), models };
  return models;
}

/** Pick the ordered list of models to try for chat/agent turns. */
async function coreModelCandidates(preferred) {
  const list = [];
  if (preferred) list.push(preferred);

  let available = null;
  try {
    available = await listModels();
  } catch { /* offline or key invalid: try the local list anyway */ }

  const usable = (id) => !available || available.some(m =>
    m.id === id && (!m.methods.length || m.methods.includes('generateContent'))
  );

  for (const id of FREE_TIER_MODELS) {
    if (!list.includes(id) && usable(id)) list.push(id);
  }
  // Never add unknown models here: some of them (e.g. gemini-omni-flash) are
  // listed for the key but have "limit: 0 on Free Tier", so falling back to
  // them only produced confusing quota errors.
  return list.length ? list : [preferred || 'gemini-3.5-flash-lite'];
}

/**
 * Run the request with the preferred model, then silently fall back through the
 * free-tier list when a model answers 429 (no quota / limit 0) or 404.
 */
async function postInteractionWithFallback(buildBody, candidates, key, hooks = {}) {
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const body = buildBody(model);
    try {
      const res = await postInteraction(body, key, hooks.signal, connectTimeoutFor(model));
      return { res, model };
    } catch (err) {
      lastErr = err;
      if (isAbortLike(err)) throw err;
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const usedSearch = tools.some(t => /google_search/.test(JSON.stringify(t)));
      if (err.status === 429 && usedSearch) {
        // Free keys often have zero quota for Google Search grounding, and the
        // Interactions endpoint is much slower than classic generateContent.
        // Going straight there (with search off) answers in ~1s instead of
        // retrying a 5s interactions call on every message.
        searchGroundingBlocked = true;
        useGenerateContentFallback = true;
        if (hooks.onLog) hooks.onLog('[SYS] Google Search quota unavailable — switching to engine without search', 'warn');
        throw err;
      }
      const retryOtherModel = lastErr.status === 429 || lastErr.status === 404 || lastErr.status === 503 || lastErr.name === 'TimeoutError';
      if (!retryOtherModel || i === candidates.length - 1) throw err;
      if (hooks.onLog) {
        const why = err.name === 'TimeoutError'
          ? 'no response'
          : err.status === 429 ? 'quota limit' : `HTTP ${err.status}`;
        hooks.onLog(`[SYS] ${model} → ${why}; switching to ${candidates[i + 1]}`, 'warn');
      }
      if (hooks.onModelSwitch) hooks.onModelSwitch(candidates[i + 1], err);
    }
  }
  throw lastErr;
}

function buildSystemInstruction() {
  const s = Store.getSettings();
  const mode = AGENT_MODES[s.agentMode] || AGENT_MODES.assistant;
  // The selected language is a hard lock: it controls the reply even when the
  // user types or speaks another language. This is what stops the assistant
  // drifting into English transliteration of Bangla speech, or the reverse.
  const langRule = s.lang === 'en'
    ? 'LANGUAGE LOCK: answer ONLY in clear English, even if the user writes or speaks Bangla. Never answer in Bangla.'
    : s.lang === 'auto'
      ? 'LANGUAGE RULE: answer in the same language as the user\'s latest message. Never mix two languages in one sentence.'
      : 'LANGUAGE LOCK: answer ONLY in natural Bangla (Bengali script), even if the user writes or speaks English. Never answer in English and never write Bangla in Latin letters.';

  const mems = Store.getMemories();
  const memBlock = mems.length
    ? '\nMemory:\n' + mems.slice(0, 10).map(m => `- ${m.key}: ${m.value}`).join('\n')
    : '';

  const openTasks = Store.getTasks().filter(t => !t.done);
  const taskBlock = openTasks.length
    ? '\nOpen tasks:\n' + openTasks.slice(0, 6).map(t => `- [${t.priority}] ${t.title}`).join('\n')
    : '';

  const persona = (s.voicePersona || 'jarvis').toLowerCase();
  const who = persona === 'myraa'
    ? 'You are MYRAA, a fast personal AI assistant.'
    : 'You are JARVIS, a fast personal AI assistant.';
  const style = persona === 'myraa'
    ? 'Style: friendly, clear, confident, very short. No filler. Never skip important work details, results, or next steps.'
    : 'Style: short, direct, calm, confident, JARVIS-like. No filler, no long intro. Never skip important work details, results, or next steps.';
  const userTitle = String(s.userTitle || '').trim();
  const userRule = userTitle
    ? `USER ADDRESS: call the user "${userTitle}" naturally and respectfully when appropriate. Do not replace their name/title with "Sir" unless "${userTitle}" is Sir.`
    : 'USER ADDRESS: do not use Sir/Boss by default. Address the user naturally without a forced title.';

  const toolBlock = (() => { try { const b = ToolServer.buildSkillPromptBlock(); return b ? '\n' + b : ''; } catch { return ''; } })();

  return `${who} ${langRule}
${style}
${userRule}
REPLY LENGTH: greetings and small talk get one short, natural, friendly sentence (for example "হ্যালো ${userTitle || ''}, বলুন।" / "Hello ${userTitle || ''}." / "Hi."). Never output a single echoed word. A normal answer is ONE or TWO short sentences. A task report is at most 3 short lines. Detail only when the user explicitly asks for it. No long intro, no repeating the question, no unsolicited advice, no offers of help.
GREETING RULE: If user says hello/hi/hey/হ্যালো/হাই, reply with a friendly hello/hi greeting in the user's language. Never reply with "নমস্কার". If user says "নমস্কার", you may reply politely in Bangla but do not force নমস্কার for hello.
APP KNOWLEDGE: you run inside this JARVIS app. You know its settings and can explain them accurately: Chat & Agent model, Live Voice model, Chat Voice engine, Voice persona (JARVIS male / MYRAA female / ARLO / FINN), Speech Recognition model, Default Language lock, Auto-Speak, Google Search grounding, clock-passcode lock, boot intro, HUD sounds, API key management, cloud account sync, Tasks & Memory workspace, realtime voice calls, mic input, the Terminal/Browser/Storage tools on the home bar, JARVIS STORAGE (on-device project files plus optional Google Drive mirror), Mobile Storage (the phone's own files, read-only), user name/title setting, and the CPU/GPU/TEMP/BATTERY/NETWORK telemetry cards. When the user asks you to build or save something, use the vault_file / save_project tools so the files live in JARVIS STORAGE. Never claim a feature that is not listed here.
If a tool/action is needed, do it and report the result briefly.
${mode.prompt}
Time: ${new Date().toLocaleString()}.${memBlock}${taskBlock}${toolBlock}`;
}

export function cleanForSpeech(text) {
  let out = String(text || '');
  out = out.replace(/```[\s\S]*?```/g, ' Code snippet is shown in chat. ');
  out = out.replace(/`([^`]+)`/g, '$1');
  out = out.replace(/\*\*|__|~~/g, '');
  out = out.replace(/^#+\s*/gm, '');
  out = out.replace(/^\s*[-*•]\s+/gm, '');
  out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

function extractApiError(errData, status, fallbackText = '') {
  const obj = Array.isArray(errData) ? (errData[0]?.error || errData[0]) : (errData?.error || errData);
  const msg = obj?.message || errData?.message || fallbackText || `HTTP ${status}`;
  const details = Array.isArray(obj?.details) ? obj.details : [];
  const reason = details.find(d => d && d.reason)?.reason || '';
  const retryInfo = details.find(d => d && d.retryDelay);
  let retrySeconds = 0;
  if (retryInfo?.retryDelay) {
    const m = String(retryInfo.retryDelay).match(/([\d.]+)s/);
    if (m) retrySeconds = Math.ceil(parseFloat(m[1]));
  }
  if (!retrySeconds) {
    const m = String(msg).match(/retry in ([\d.]+)\s*s/i);
    if (m) retrySeconds = Math.ceil(parseFloat(m[1]));
  }
  const e = new Error(msg);
  e.status = status;
  e.reason = reason;
  e.retrySeconds = retrySeconds;
  e.apiStatus = obj?.status || '';
  return e;
}

export function friendlyApiError(err) {
  const status = err?.status || 0;
  const msg = String(err?.message || err || '');
  const reason = String(err?.reason || '');
  if (err?.name === 'AbortError') return 'Request cancelled.';
  if (err?.name === 'TimeoutError' || (status === 0 && /did not answer/i.test(msg))) {
    return 'Gemini did not respond in time. Check your internet connection and try again.';
  }
  if (reason === 'API_KEY_INVALID' || (status === 400 && /api key not valid/i.test(msg))) {
    return '[HTTP 400] Invalid API key. Get a new key from aistudio.google.com/apikey and paste it in Settings.';
  }
  if (status === 400) return `[HTTP 400] ${msg.slice(0, 160)}`;
  if (status === 401 || status === 403) return `[HTTP ${status}] API key rejected: ${msg.slice(0, 140)}`;
  if (status === 404) {
    return '[HTTP 404] This model is not available for this key. Select 3.5 LITE in Settings → Chat Model.';
  }
  if (status === 429) {
    const wait = err?.retrySeconds ? ` Try again in ${err.retrySeconds}s.` : '';
    const current = (() => { try { return Store.getSettings().coreModel; } catch { return ''; } })();
    const onFreeModel = FREE_TIER_MODELS.includes(current);
    if (/limit:\s*0/.test(msg)) {
      if (onFreeModel) {
        return `[HTTP 429] This key has no free quota left today (limit 0).${wait} Try again later or use a new API key.`;
      }
      return `[HTTP 429] This model is paid-only on this key (no free quota). Select 3.5 LITE in Settings → Chat Model.${wait}`;
    }
    if (onFreeModel) {
      return `[HTTP 429] Daily free quota reached.${wait} Try again later or use a new API key.`;
    }
    return `[HTTP 429] Daily quota reached.${wait} Select 3.5 LITE in Settings → Chat Model for the free tier.`;
  }
  if (status >= 500) return `[HTTP ${status}] Gemini server is busy. Please try again in a moment.`;
  if (/Failed to fetch|NetworkError|network/i.test(msg)) return 'Cannot reach Gemini API. Check your internet connection.';
  return msg.replace(/[A-Za-z0-9_\-]{24,}/g, '[redacted]').slice(0, 180) || 'Unexpected error.';
}
function streamErrorStatus(code, message) {
  const c = (String(code || '') + ' ' + String(message || '')).toLowerCase();
  if (/rate_limit|quota|resource_exhausted/.test(c)) return 429;
  if (/api_key_invalid|invalid_argument|bad_request/.test(c)) return 400;
  if (/not_found/.test(c)) return 404;
  if (/permission|unauthenticated/.test(c)) return 403;
  if (/unavailable|internal|overloaded|high_demand/.test(c)) return 503;
  return 500;
}

function readWithIdle(reader, idleMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error('Gemini stream stalled (no data).'), {
        name: 'TimeoutError',
        status: 0,
      }));
    }, idleMs);
    reader.read().then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

async function parseSseStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let gotChunk = false;

  const emit = async (payload) => {
    if (!payload || payload === '[DONE]') return;
    let evt;
    try { evt = JSON.parse(payload); } catch { return; }
    // Servers can answer HTTP 200 and still report a failure inside the stream
    // (e.g. "Rate limit exceeded ... limit: 0 on Free Tier"). That used to be
    // swallowed, so the turn ended with an empty "(Done)" bubble.
    if (evt && (evt.event_type === 'error' || (evt.error && !evt.candidates))) {
      const e = evt.error || {};
      const msg = e.message || e.status || 'Gemini stream error';
      throw Object.assign(new Error(msg), {
        status: streamErrorStatus(e.code || e.status, msg),
        reason: String(e.code || ''),
      });
    }
    try {
      await onEvent(evt);
    } catch {
      // ignore handler hiccups (partial payloads etc.)
    }
  };

  while (true) {
    let chunk;
    try {
      // A paid model on a free key can accept the request and send nothing.
      // The first chunk gets a tighter deadline than the gaps inside a reply.
      chunk = await readWithIdle(reader, gotChunk ? 15000 : 6000);
    } catch (err) {
      try { reader.cancel(); } catch { /* ignore */ }
      throw err;
    }
    const { done, value } = chunk;
    if (done) break;
    gotChunk = true;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) continue;
      await emit(line.slice(5).trim());
    }
  }
  if (buf.trim().startsWith('data:')) {
    await emit(buf.trim().slice(5).trim());
  }
}

async function fetchJsonOrThrow(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const res = await fetchWithTimeout(url, options, timeoutMs);
  if (!res.ok) {
    let parsed = null;
    let raw = '';
    try {
      raw = await res.text();
      parsed = JSON.parse(raw);
    } catch { /* ignore */ }
    throw extractApiError(parsed, res.status, raw.slice(0, 180));
  }
  return res;
}

async function postInteraction(body, apiKey, signal, timeoutMs = REQUEST_TIMEOUT_MS) {
  const key = cleanApiKey(apiKey);
  return fetchJsonOrThrow(INTERACTIONS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key,
    },
    body: JSON.stringify(body),
    signal,
  }, timeoutMs);
}

async function postGenerateContent(model, body, apiKey, stream = false, signal, timeoutMs = REQUEST_TIMEOUT_MS) {
  const key = cleanApiKey(apiKey);
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return fetchJsonOrThrow(`${MODELS_BASE}/${encodeURIComponent(model)}:${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key,
    },
    body: JSON.stringify(body),
    signal,
  }, timeoutMs);
}

/* ===== STREAMING GEMINI TTS SCHEDULER ===== */
class StreamingTtsManager {
  constructor() {
    this.epoch = 0;
    this.queue = [];
    this.running = false;
    this.ctrl = null;
    this.onStateChange = null;
    this.onError = null;
    this._activeUtterance = null;
    this._needsCancelDelay = false;
  }

  stop() {
    this.epoch++;
    const dropped = this.queue.splice(0);
    for (const item of dropped) {
      try { item?.cb?.onEnd?.(); } catch {}
    }
    this._activeUtterance = null;
    if (this.ctrl) {
      try { this.ctrl.abort(); } catch { /* ignore */ }
      this.ctrl = null;
    }
    try {
      if (window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
        window.speechSynthesis.cancel();
        this._needsCancelDelay = true;
      }
    } catch {}
    if (typeof this.liveStop === 'function') {
      try { this.liveStop(); } catch {}
    }
    AudioEngine.interruptPlayback();
    this.running = false;
    if (this.onStateChange) this.onStateChange(false);
  }

  enqueue(rawText, cb = null) {
    const text = cleanForSpeech(rawText);
    if (!text) {
      try { cb?.onEnd?.(); } catch {}
      return;
    }
    this.queue.push({ text, cb });
    if (!this.running) {
      this._drain(this.epoch);
    }
  }

  // Gemini TTS is quota-limited on free keys. Keep a small daily budget and
  // pause it after a 429 instead of retrying (and erroring) on every sentence.
  _ttsBudgetLeft(s) {
    const today = new Date().toISOString().slice(0, 10);
    if (s.ttsUsedDate !== today) return 12;
    return Math.max(0, 12 - (Number(s.ttsUsedCount) || 0));
  }

  _countTtsUse() {
    const today = new Date().toISOString().slice(0, 10);
    const s = Store.getSettings();
    const used = s.ttsUsedDate === today ? (Number(s.ttsUsedCount) || 0) : 0;
    try { Store.updateSettings({ ttsUsedDate: today, ttsUsedCount: used + 1 }); } catch {}
  }

  _markQuotaExhausted() {
    // A 429 can be a per-minute rate limit or the daily quota. Pause Gemini
    // TTS briefly first; if it happens twice in a day, rest until midnight.
    const today = new Date().toISOString().slice(0, 10);
    const s = Store.getSettings();
    const hits = (s.ttsQuotaDate === today ? (Number(s.ttsQuotaHits) || 0) : 0) + 1;
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const until = hits >= 2 ? midnight.getTime() : Date.now() + 15 * 60 * 1000;
    try { Store.updateSettings({ ttsQuotaUntil: until, ttsQuotaDate: today, ttsQuotaHits: hits }); } catch {}
  }

  // Merge queued chunks so one Gemini request covers as much text as possible.
  async _collect(first, myEpoch, maxLen = 1400, waitMs = 160) {
    let text = (first || '').trim();
    const end = Date.now() + waitMs;
    while (this.epoch === myEpoch && Date.now() < end && text.length < maxLen) {
      if (this.queue.length) {
        const next = this.queue.shift();
        if ((text + ' ' + next).length <= maxLen) { text = (text + ' ' + next).trim(); continue; }
        this.queue.unshift(next);
        break;
      }
      await new Promise(r => setTimeout(r, 40));
    }
    while (this.queue.length && text.length < maxLen) {
      const next = this.queue.shift();
      if ((text + ' ' + next).length <= maxLen) text = (text + ' ' + next).trim();
      else { this.queue.unshift(next); break; }
    }
    return text;
  }

  async _drain(myEpoch) {
    const s = Store.getSettings();
    const key = cleanApiKey(s.apiKey);
    this.running = true;
    if (this.onStateChange) this.onStateChange(true);
    await AudioEngine.unlock();

    const hasBrowserTts = typeof window !== 'undefined' && !!window.speechSynthesis && !!window.SpeechSynthesisUtterance;
    let preferBrowser = s.ttsEngine === 'browser' ? hasBrowserTts : (!key && hasBrowserTts);
    let geminiBlocked = !key
      || Date.now() < (Number(s.ttsQuotaUntil) || 0)
      || this._ttsBudgetLeft(s) <= 0;
    let liveTtsOk = typeof this.liveSpeak === 'function' && !!key && s.ttsEngine !== 'browser';

    while (this.epoch === myEpoch && this.queue.length) {
      const item = this.queue.shift();
      const text = item?.text || '';
      const cb = item?.cb || null;
      if (!text) {
        try { cb?.onEnd?.(); } catch {}
        continue;
      }

      let played = false;
      let lastErr = null;

      // 1. Instant Browser TTS when preferred & voice exists for this language
      if (preferBrowser && hasBrowserTts) {
        try {
          await this._browserSpeakAsync(text, cb);
          played = true;
        } catch (err) {
          if (err?.message === 'NO_LANG_VOICE' || err?.message === 'TTS_START_TIMEOUT') {
            preferBrowser = false; // switch seamlessly to Gemini/Live neural voice
          }
        }
      }
      if (played) continue;

      // 2. Low-latency Realtime WebSocket voice (same JARVIS/MYRAA voice, no REST lag)
      if (!played && liveTtsOk) {
        try {
          await this.liveSpeak(text, {
            onAudioStart: (info) => {
              try { cb?.onStart?.({ delayMs: info?.delayMs || 0, durationMs: info?.durationMs || Math.max(900, text.length * 68), text }); } catch {}
            }
          });
          try { cb?.onEnd?.(); } catch {}
          played = true;
        } catch (err) {
          if (err?.name === 'AbortError' || this.epoch !== myEpoch) break;
          liveTtsOk = false;
        }
      }
      if (played) continue;

      // 3. Gemini REST TTS fallback
      if (!played && !geminiBlocked) {
        try {
          await this._streamSentence(text, s, key, myEpoch, cb);
          played = true;
          this._countTtsUse();
        } catch (err) {
          lastErr = err;
          if (err?.name === 'AbortError' || this.epoch !== myEpoch) break;
          if (lastErr?.status === 429) {
            geminiBlocked = true;
            this._markQuotaExhausted();
            if (this.onQuota) { try { this.onQuota(); } catch {} }
          }
        }
      }
      if (played) continue;

      // 4. Final fallback: browser TTS even if start was slow
      if (hasBrowserTts) {
        try {
          await this._browserSpeakAsync(text, cb);
          played = true;
        } catch {}
      }

      if (!played) {
        try { cb?.onEnd?.(); } catch {}
        if (lastErr && lastErr.status !== 429 && this.epoch === myEpoch && this.onError) {
          try { this.onError(lastErr); } catch {}
        }
      }
    }

    if (this.epoch === myEpoch) {
      const waitEnd = Date.now() + 30000;
      while (this.epoch === myEpoch && !this.queue.length && (AudioEngine.isPlaying() || (window.speechSynthesis && window.speechSynthesis.speaking)) && Date.now() < waitEnd) {
        await new Promise(r => setTimeout(r, 90));
      }
      if (this.epoch === myEpoch && this.queue.length) {
        this._drain(myEpoch);
        return;
      }
      if (this.epoch === myEpoch) {
        this.running = false;
        if (this.onStateChange) this.onStateChange(false);
      }
    } else {
      this.running = false;
    }
  }

  async _streamSentence(text, settings, key, myEpoch, cb = null) {
    this.ctrl = new AbortController();
    const preferred = settings.ttsModel || 'gemini-3.8-flash-tts';
    const voice = resolveVoiceName(settings);
    const candidates = [preferred, 'gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']
      .filter((v, i, a) => v && a.indexOf(v) === i);

    let lastErr = null;
    const started = Date.now();
    for (const ttsModel of candidates) {
      if (this.epoch !== myEpoch) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (Date.now() - started > 15000) break;

      try {
        const gcRes = await postGenerateContent(ttsModel, {
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          }
        }, key, false, this.ctrl.signal, 12000);

        const gcData = await gcRes.json();
        const parts = gcData?.candidates?.[0]?.content?.parts || [];
        let played = false;
        let firstChunk = true;
        for (const p of parts) {
          if (p.inlineData?.data && this.epoch === myEpoch) {
            played = true;
            AudioEngine.enqueuePcmBase64(p.inlineData.data, 24000, (info) => {
              if (firstChunk) {
                firstChunk = false;
                try { cb?.onStart?.({ delayMs: info?.delayMs || 0, durationMs: info?.durationMs || Math.max(800, text.length * 68), text }); } catch {}
              }
            });
          }
        }
        if (played) {
          try { cb?.onEnd?.(); } catch {}
          if (ttsModel !== preferred) { try { Store.updateSettings({ ttsModel }); } catch {} }
          return;
        }
      } catch (err) {
        lastErr = err;
        if (err?.name === 'AbortError' || this.epoch !== myEpoch) throw err;
        continue;
      }
    }

    throw lastErr || new Error('No audio returned by Gemini TTS');
  }

  _pickBrowserVoice(lang) {
    try {
      const synth = window.speechSynthesis;
      if (!synth) return null;
      const voices = synth.getVoices() || [];
      if (!voices.length) return null;
      const wantBangla = /^bn/i.test(lang);
      const langPrefix = wantBangla ? 'bn' : 'en';
      const pool = voices.filter(v => (v.lang || '').toLowerCase().startsWith(langPrefix));
      const anyPool = pool.length ? pool : voices;
      const nameOf = (v) => ((v.name || '') + ' ' + (v.voiceURI || '')).toLowerCase();
      const isMale = (v) => /male|daniel|alex|fred|jorge|tom|david|mark|james|rishi|george|arthur|ryan|liam|christopher|eric|guy|roger|hemant|prabhat|sajid|bangladesh male|google uk english male|microsoft david|microsoft mark/.test(nameOf(v));
      const isFemale = (v) => /female|samantha|karen|victoria|zira|susan|hazel|tessa|moira|fiona|veena|nicky|serena|kate|jenny|aria|sonia|natasha|kalpana|swara|google uk english female|microsoft zira/.test(nameOf(v));
      const persona = (Store.getSettings().voicePersona || 'jarvis').toLowerCase();
      const wantFemale = persona === 'myraa';

      if (wantFemale) {
        const female = anyPool.find(v => isFemale(v) && !isMale(v));
        if (female) return female;
        const googleFemale = anyPool.find(v => /google/i.test(nameOf(v)) && !isMale(v));
        if (googleFemale) return googleFemale;
        const notMale = anyPool.find(v => !isMale(v));
        return notMale || anyPool[0] || null;
      }

      // JARVIS male
      const male = anyPool.find(v => isMale(v) && !isFemale(v));
      if (male) return male;
      const googleNotFemale = anyPool.find(v => /google/i.test(nameOf(v)) && !isFemale(v));
      if (googleNotFemale) return googleNotFemale;
      const notFemale = anyPool.find(v => !isFemale(v));
      return notFemale || anyPool[0] || null;
    } catch { return null; }
  }

  async _browserSpeakAsync(text, cb = null) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
      throw new Error('NO_BROWSER_TTS');
    }
    if (this._needsCancelDelay) {
      this._needsCancelDelay = false;
      await new Promise(r => setTimeout(r, 40));
    }
    let voices = [];
    try { voices = window.speechSynthesis.getVoices() || []; } catch {}
    const isBn = /[\u0980-\u09FF]/.test(text);
    const targetLang = isBn ? 'bn-BD' : 'en-US';
    if (isBn && voices.length && !voices.some(v => /^bn/i.test(v.lang || ''))) {
      throw new Error('NO_LANG_VOICE');
    }

    return new Promise((resolve, reject) => {
      try {
        const u = new window.SpeechSynthesisUtterance(text);
        this._activeUtterance = u;
        u.lang = targetLang;
        const v = this._pickBrowserVoice(targetLang);
        if (v) {
          u.voice = v;
          if (v.lang) u.lang = v.lang;
        }
        const persona = (Store.getSettings().voicePersona || 'jarvis').toLowerCase();
        if (persona === 'myraa') {
          u.rate = 1.02;
          u.pitch = 1.05;
        } else if (persona === 'arlo') {
          u.rate = 0.96;
          u.pitch = 0.74;
        } else if (persona === 'finn') {
          u.rate = 1.04;
          u.pitch = 0.90;
        } else {
          u.rate = 0.99;
          u.pitch = 0.80;
        }
        u.volume = 1;
        let started = false;
        let done = false;
        const startWatch = setTimeout(() => {
          if (!started && !done) {
            done = true;
            this._activeUtterance = null;
            try { window.speechSynthesis.cancel(); } catch {}
            reject(new Error('TTS_START_TIMEOUT'));
          }
        }, 700);
        const safetyEnd = setTimeout(() => finish(), Math.max(4500, text.length * 140));
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(startWatch);
          clearTimeout(safetyEnd);
          this._activeUtterance = null;
          try { cb?.onEnd?.(); } catch {}
          resolve();
        };
        u.onstart = () => {
          started = true;
          clearTimeout(startWatch);
          try { cb?.onStart?.({ delayMs: 0, durationMs: Math.max(550, text.length * 64), text }); } catch {}
        };
        u.onboundary = (e) => {
          if (typeof e?.charIndex === 'number') {
            try { cb?.onBoundary?.(e.charIndex); } catch {}
          }
        };
        u.onend = finish;
        u.onerror = finish;
        window.speechSynthesis.speak(u);
      } catch (err) {
        this._activeUtterance = null;
        reject(err);
      }
    });
  }

  _browserFallbackSpeak(text) {
    this._browserSpeakAsync(text).catch(() => {});
  }
}

export const GeminiTTS = new StreamingTtsManager();

/* ===== GEMINI STT (gemini-3.5-transcribe) ===== */
function sttLanguageHint() {
  const lang = Store.getSettings().lang;
  if (lang === 'bn') {
    return 'Write spoken Bangla naturally in Bengali script (বাংলা). Keep English app/tech terms (like JARVIS, API key, Google Drive, Firebase, login, APK, phone, Chat) cleanly as spoken without garbling them. Never transliterate Bangla sentences into Latin letters.';
  }
  if (lang === 'en') {
    return 'Write the transcript in natural English. If the speaker uses Bangla words, translate them accurately into clear English.';
  }
  return 'The speaker may speak Bangla or English, or mixed Banglish. Transcribe accurately word for word in natural Bengali script for Bangla and English script for English words. Never write Bangla in Latin letters.';
}

function cleanTranscript(raw) {
  let out = String(raw || '').trim();
  out = out.replace(/^(transcript|transcription|text|output)\s*[:：-]\s*/i, '');
  out = out.replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '');
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

export async function transcribeWithGemini(wavBase64, mimeType = 'audio/wav') {
  const s = Store.getSettings();
  const key = cleanApiKey(s.apiKey);
  if (!key) throw new Error('Gemini API key is missing.');

  const exec = Store.pushExec({
    type: 'stt',
    title: 'Gemini STT',
    detail: s.sttModel || 'gemini-3.5-transcribe',
    status: 'running',
  });
  const t0 = performance.now();
  const audioPrompt = [
    'Transcribe the speech in this audio exactly as spoken, word for word.',
    sttLanguageHint(),
    'Keep names, numbers, and mixed Bangla/English words exactly as heard.',
    'Do not summarise, correct grammar, or add anything.',
    'If a word is unclear, write your single best guess.',
    'Output only the transcription text, with no labels or quotes.'
  ].join(' ');

  // Go straight to generateContent audio understanding (avoids extra round-trip).
  try {
    let lastErr = null;
    const sttCandidates = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'];
    for (const model of sttCandidates) {
      try {
        const gcRes = await postGenerateContent(model, {
          contents: [{
            role: 'user',
            parts: [
              { text: audioPrompt },
              { inlineData: { mimeType, data: wavBase64 } }
            ]
          }],
          generationConfig: { temperature: 0, maxOutputTokens: 512 },
        }, key, false, undefined, 60000);
        const data2 = await gcRes.json();
        const text = cleanTranscript((data2?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join(''));
        Store.updateExec(exec.id, { status: 'ok', ms: Math.round(performance.now() - t0) });
        if (text) return text;
      } catch (err2) {
        lastErr = err2;
        if (![400, 404, 429, 503].includes(err2.status)) break;
      }
    }
    Store.updateExec(exec.id, { status: 'err', ms: Math.round(performance.now() - t0), result: lastErr ? friendlyApiError(lastErr) : 'Empty transcript' });
    if (lastErr) throw lastErr;
    return '';
  } catch (err) {
    Store.updateExec(exec.id, { status: 'err', ms: Math.round(performance.now() - t0), result: friendlyApiError(err) });
    throw err;
  }
}

/* ===== STREAMING GENERATECONTENT FALLBACK LOOP ===== */
async function runGenerateContentTurn(userText, hooks, settings, key, speakState) {
  const session = Store.getActiveSession();
  const history = (session.messages || [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.text && m.text !== '…')
    .slice(-8)
    .map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: m.text }]
    }));

  // Ensure the last turn is the current user message
  if (!history.length || history[history.length - 1].role !== 'user' || history[history.length - 1].parts[0].text !== userText) {
    history.push({ role: 'user', parts: [{ text: userText }] });
  }

  let includeSearch = !!settings.googleSearch && !searchGroundingBlocked;

  for (let hop = 0; hop < 6; hop++) {
    const body = {
      systemInstruction: { parts: [{ text: buildSystemInstruction() }] },
      contents: history,
      tools: getGenerateContentTools(includeSearch),
      generationConfig: { maxOutputTokens: 1024, temperature: 0.7 },
    };

    let res;
    let model = Store.getSettings().coreModel;
    try {
      res = await postGenerateContent(model, body, key, true, hooks.signal, connectTimeoutFor(model));
    } catch (err) {
      if (err.status === 400 && includeSearch) {
        includeSearch = false;
        body.tools = getGenerateContentTools(false);
        res = await postGenerateContent(model, body, key, true, hooks.signal);
      } else if (err.status === 429 && includeSearch && !searchGroundingBlocked) {
        searchGroundingBlocked = true;
        includeSearch = false;
        body.tools = getGenerateContentTools(false);
        if (hooks.onLog) hooks.onLog('[SYS] Google Search quota unavailable — running without search', 'warn');
        res = await postGenerateContent(model, body, key, true, hooks.signal);
      } else if (err.status === 429 || err.status === 404 || err.status === 503 || err.name === 'TimeoutError') {
        const list = await coreModelCandidates(model);
        for (const candidate of list.slice(1)) {
          try {
            body.model = candidate;
            res = await postGenerateContent(candidate, body, key, true, hooks.signal, connectTimeoutFor(candidate));
            model = candidate;
            Store.updateSettings({ coreModel: candidate });
            if (hooks.onLog) hooks.onLog(`[SYS] ${err.status} → MODEL ${candidate.toUpperCase()}`, 'warn');
            if (hooks.onModelSwitch) hooks.onModelSwitch(candidate);
            break;
          } catch { /* try the next model */ }
        }
        if (!res) throw err;
      } else {
        throw err;
      }
    }

    const functionCalls = [];
    let modelTurnParts = [];

    await parseSseStream(res, (evt) => {
      const parts = evt?.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (part.text) {
          speakState.fullText += part.text;
          if (hooks.onTextDelta) hooks.onTextDelta(speakState.fullText);
          speakState.flushPending(false);
        }
        if (part.functionCall) {
          functionCalls.push(part.functionCall);
          modelTurnParts.push(part);
        }
      }
    });

    if (!functionCalls.length) break;

    history.push({ role: 'model', parts: modelTurnParts });
    const fnRespParts = [];
    for (const fc of functionCalls) {
      const toolEntry = { name: fc.name, args: fc.args || {}, status: 'running' };
      speakState.toolHistory.push(toolEntry);
      if (hooks.onToolsUpdate) hooks.onToolsUpdate([...speakState.toolHistory]);

      const toolResult = await executeTool(fc.name, fc.args || {}, {
        onLog: hooks.onLog,
        onTimerDone: hooks.onTimerDone,
      });
      toolEntry.status = toolResult?.error ? 'err' : 'ok';
      toolEntry.result = toolResult;
      if (hooks.onToolsUpdate) hooks.onToolsUpdate([...speakState.toolHistory]);

      fnRespParts.push({
        functionResponse: { name: fc.name, response: { result: toolResult } }
      });
    }
    history.push({ role: 'user', parts: fnRespParts });
  }
}

/**
 * Run the classic engine and, if the selected model stalls (paid model on a
 * free key) or answers 429/503, retry on a known free-tier model instead of
 * leaving the chat at "AGENT THINKING…" forever.
 */
async function runGenerateContentWithRetry(userText, hooks, s, key, speakState) {
  const resetPartial = () => {
    speakState.fullText = '';
    speakState.spokenCursor = 0;
    if (hooks.onTextDelta) hooks.onTextDelta('');
  };
  try {
    await runGenerateContentTurn(userText, hooks, s, key, speakState);
  } catch (err) {
    const retriable = err?.name === 'TimeoutError' || err?.status === 429 || err?.status === 503;
    if (!retriable) throw err;
    const current = Store.getSettings().coreModel;
    const next = FREE_TIER_MODELS.find(id => id !== current) || 'gemini-3.5-flash-lite';
    if (next === current) throw err;
    resetPartial();
    if (hooks.onLog) hooks.onLog(`[SYS] ${current.toUpperCase()} unavailable → trying ${next.toUpperCase()}`, 'warn');
    Store.updateSettings({ coreModel: next });
    if (hooks.onModelSwitch) hooks.onModelSwitch(next);
    await runGenerateContentTurn(userText, hooks, Store.getSettings(), key, speakState);
  }
}

/* ===== CORE AGENT ENGINE (STREAMING + AUTONOMOUS TOOL LOOP) ===== */
export async function runAgentTurn(userText, hooks = {}) {
  const s = Store.getSettings();
  const key = cleanApiKey(s.apiKey);
  if (!key) throw Object.assign(new Error('No Gemini API key configured.'), { status: 401 });

  const session = Store.getActiveSession();
  let previousId = session.lastInteractionId || null;
  let currentInput = userText;
  let includeSearch = !!s.googleSearch && !searchGroundingBlocked;

  const speakState = {
    fullText: '',
    spokenCursor: 0,
    toolHistory: [],
    // Set when the realtime voice already spoke this turn: the text fallback
    // may then show the words without speaking them a second time.
    suppress: !!hooks.suppressSpeech,
    flushPending(flush) {
      if (this.suppress || !s.autoSpeak) return;
      const emitPhrase = (rawChunk, advanceBy) => {
        const startOffset = this.spokenCursor;
        const endOffset = startOffset + advanceBy;
        this.spokenCursor = endOffset;
        if (typeof hooks.onSpeakPhrase === 'function') {
          hooks.onSpeakPhrase(rawChunk, startOffset, endOffset);
        } else {
          GeminiTTS.enqueue(rawChunk);
        }
      };

      while (true) {
        const unsent = this.fullText.slice(this.spokenCursor);
        if (!unsent.trim()) break;
        if (flush) {
          emitPhrase(unsent, unsent.length);
          break;
        }
        const isFirst = this.spokenCursor === 0;
        // Start fast on the first phrase, then keep full natural sentences so
        // speech never stutters or cuts awkwardly at the end.
        let match = unsent.match(/^([\s\S]*?[.!?\u0964\n])(\s+|$)/);
        if (!match && isFirst) match = unsent.match(/^([\s\S]*?[,:;\u2014])(\s+|$)/);
        const minPunct = isFirst ? 6 : 14;
        if (match && match[1].trim().length >= minPunct) {
          emitPhrase(match[1], match[0].length);
          continue;
        }
        const maxNoPunct = isFirst ? 38 : 140;
        if (unsent.trim().length >= maxNoPunct) {
          const cut = unsent.slice(0, maxNoPunct);
          const lastSpace = cut.lastIndexOf(' ');
          if (lastSpace > 4) {
            emitPhrase(cut.slice(0, lastSpace), lastSpace + 1);
            continue;
          }
        }
        break;
      }
    }
  };

  if (useGenerateContentFallback) {
    await runGenerateContentWithRetry(userText, hooks, s, key, speakState);
    speakState.flushPending(true);
    return { text: speakState.fullText.trim() || '(Done)', tools: speakState.toolHistory };
  }

  const candidates = await coreModelCandidates(s.coreModel);
  let useGenConfig = true;

  for (let hop = 0; hop < 6; hop++) {
    const makeBody = (model) => {
      const body = {
        model,
        input: currentInput,
        system_instruction: buildSystemInstruction(),
        tools: getInteractionsTools(includeSearch),
        stream: true,
      };
      if (useGenConfig) {
        body.generation_config = {
          thinking_level: /flash-lite/.test(model) ? 'minimal' : 'low',
          max_output_tokens: 8192,
        };
      }
      if (previousId) body.previous_interaction_id = previousId;
      return body;
    };

    const request = async () => {
      const out = await postInteractionWithFallback(makeBody, candidates, key, {
        signal: hooks.signal,
        onLog: hooks.onLog,
        onModelSwitch: (next) => {
          // A new model cannot continue an interaction started by another one.
          previousId = null;
          Store.setLastInteractionId(null);
          if (hooks.onModelSwitch) hooks.onModelSwitch(next);
        },
      });
      if (out.model !== Store.getSettings().coreModel) {
        Store.updateSettings({ coreModel: out.model });
        if (hooks.onLog) hooks.onLog(`[SYS] MODEL → ${out.model.toUpperCase()}`, 'warn');
      }
      return out;
    };

    let res = null;
    let err = null;
    try {
      res = (await request()).res;
    } catch (e) {
      err = e;
    }

    if (!res && err && err.status === 400 && previousId) {
      previousId = null;
      Store.setLastInteractionId(null);
      try { res = (await request()).res; } catch (e2) { err = e2; }
    }
    if (!res && err && err.status === 400 && includeSearch) {
      includeSearch = false;
      try { res = (await request()).res; } catch (e3) { err = e3; }
    }
    if (!res && err && err.status === 400 && useGenConfig) {
      useGenConfig = false;
      try { res = (await request()).res; } catch (e4) { err = e4; }
    }
    if (!res) {
      if (err && ([400, 404, 429, 503].includes(err.status) || err.name === 'TimeoutError') && err.reason !== 'API_KEY_INVALID') {
        if (hooks.onLog) hooks.onLog(`[SYS] FALLBACK → generateContent (${err.status || err.name})`, 'warn');
        useGenerateContentFallback = true;
        await runGenerateContentWithRetry(userText, hooks, s, key, speakState);
        speakState.flushPending(true);
        return { text: speakState.fullText.trim() || '(Done)', tools: speakState.toolHistory };
      }
      throw err;
    }

    let completedInteraction = null;
    let thoughtExecId = null;

    try {
    await parseSseStream(res, (evt) => {
      if (evt.event_type === 'interaction.created' && evt.interaction?.id) {
        previousId = evt.interaction.id;
      } else if (evt.event_type === 'step.start' && evt.step) {
        if (evt.step.type === 'thought' && !thoughtExecId) {
          const ex = Store.pushExec({ type: 'thought', title: 'Reasoning', detail: s.coreModel, status: 'running' });
          thoughtExecId = ex.id;
        } else if (evt.step.type === 'google_search_call') {
          Store.pushExec({ type: 'search', title: 'Google Search', detail: 'Grounding query…', status: 'ok' });
          if (hooks.onLog) hooks.onLog('[CMD] GOOGLE SEARCH GROUNDING', 'dim');
        }
      } else if (evt.event_type === 'step.delta' && evt.delta) {
        if (evt.delta.type === 'text' && evt.delta.text) {
          speakState.fullText += evt.delta.text;
          if (hooks.onTextDelta) hooks.onTextDelta(speakState.fullText);
          speakState.flushPending(false);
        } else if (evt.delta.type === 'thought_summary' && evt.delta.text && thoughtExecId) {
          Store.updateExec(thoughtExecId, { result: evt.delta.text.slice(0, 120) });
        }
      } else if (evt.event_type === 'step.stop' && thoughtExecId) {
        Store.updateExec(thoughtExecId, { status: 'ok' });
        thoughtExecId = null;
      } else if (evt.event_type === 'interaction.completed' && evt.interaction) {
        completedInteraction = evt.interaction;
        if (evt.interaction.id) previousId = evt.interaction.id;
      }
    });
    } catch (streamErr) {
      if (thoughtExecId) Store.updateExec(thoughtExecId, { status: 'err' });
      thoughtExecId = null;
      if (!isAbortLike(streamErr) && [400, 404, 429, 503].includes(streamErr.status)) {
        if (hooks.onLog) hooks.onLog(`[SYS] STREAM ${streamErr.status} → generateContent fallback`, 'warn');
        // A stream can fail after some deltas arrived. Drop that partial text so
        // the fallback answer does not get glued onto it ("... [pause] ..." + full text).
        speakState.fullText = '';
        speakState.spokenCursor = 0;
        if (hooks.onTextDelta) hooks.onTextDelta('');
        useGenerateContentFallback = true;
        await runGenerateContentWithRetry(userText, hooks, s, key, speakState);
        speakState.flushPending(true);
        return { text: speakState.fullText.trim() || '(Done)', tools: speakState.toolHistory };
      }
      throw streamErr;
    }

    if (thoughtExecId) Store.updateExec(thoughtExecId, { status: 'ok' });

    const steps = completedInteraction?.steps || [];
    const fnCalls = steps.filter(st => st.type === 'function_call');

    if (!speakState.fullText && steps.length) {
      let fallbackOut = '';
      for (const st of steps) {
        if (st.type === 'model_output' && Array.isArray(st.content)) {
          for (const c of st.content) if (c.type === 'text' && c.text) fallbackOut += c.text;
        }
      }
      if (fallbackOut) {
        speakState.fullText = fallbackOut;
        if (hooks.onTextDelta) hooks.onTextDelta(speakState.fullText);
      }
    }

    if (!fnCalls.length) break;

    const resultsInput = [];
    for (const fc of fnCalls) {
      const toolEntry = { name: fc.name, args: fc.arguments || {}, status: 'running' };
      speakState.toolHistory.push(toolEntry);
      if (hooks.onToolsUpdate) hooks.onToolsUpdate([...speakState.toolHistory]);

      const toolResult = await executeTool(fc.name, fc.arguments || {}, {
        onLog: hooks.onLog,
        onTimerDone: hooks.onTimerDone,
      });
      toolEntry.status = toolResult?.error ? 'err' : 'ok';
      toolEntry.result = toolResult;
      if (hooks.onToolsUpdate) hooks.onToolsUpdate([...speakState.toolHistory]);

      resultsInput.push({
        type: 'function_result',
        name: fc.name,
        call_id: fc.id,
        result: [{ type: 'text', text: JSON.stringify(toolResult) }],
      });
    }
    currentInput = resultsInput;
  }

  if (previousId) Store.setLastInteractionId(previousId);
  speakState.flushPending(true);

  return {
    text: speakState.fullText.trim() || '(Done)',
    tools: speakState.toolHistory,
  };
}

export async function testGeminiConnection() {
  const s = Store.getSettings();
  const key = cleanApiKey(s.apiKey);
  if (!key) throw new Error('Paste your API key first.');

  // Fast direct probe on active model first (avoids slow 200-model listModels fetch).
  const quickModels = [s.coreModel, 'gemini-3.5-flash-lite', 'gemini-3.8-flash']
    .filter((v, i, a) => v && a.indexOf(v) === i);
  let firstErr = null;
  for (const model of quickModels.slice(0, 2)) {
    try {
      const gcRes = await postGenerateContent(model, {
        contents: [{ role: 'user', parts: [{ text: 'OK' }] }],
        generationConfig: { maxOutputTokens: 2 },
      }, key, false, undefined, 5000);
      await gcRes.json();
      useGenerateContentFallback = true;
      if (model !== s.coreModel) Store.updateSettings({ coreModel: model });
      return { ok: true, model, engine: 'generateContent', models: [] };
    } catch (err) {
      if (!firstErr) firstErr = err;
      if (err.reason === 'API_KEY_INVALID' || /api key not valid/i.test(String(err.message))) throw err;
    }
  }

  let models = [];
  try {
    models = await listModels(true);
  } catch (err) {
    if (err.reason === 'API_KEY_INVALID' || /api key not valid/i.test(String(err.message))) throw err;
  }
  const ids = new Set(models.map(m => m.id));
  const canGenerate = models.filter(m => !m.methods.length || m.methods.includes('generateContent'));

  const preferred = [];
  const push = (id) => { if (id && !preferred.includes(id)) preferred.push(id); };
  FREE_TIER_MODELS.forEach(id => { if (!ids.size || ids.has(id)) push(id); });
  canGenerate.filter(m => /flash/.test(m.id)).forEach(m => push(m.id));

  for (const model of preferred.slice(0, 2)) {
    try {
      const gcRes = await postGenerateContent(model, {
        contents: [{ role: 'user', parts: [{ text: 'OK' }] }],
        generationConfig: { maxOutputTokens: 2 },
      }, key, false, undefined, 6000);
      await gcRes.json();
      useGenerateContentFallback = true;
      if (model !== s.coreModel) Store.updateSettings({ coreModel: model });
      return { ok: true, model, engine: 'generateContent', models: models.map(m => m.id) };
    } catch (err) {
      if (!firstErr) firstErr = err;
      if (err.reason === 'API_KEY_INVALID' || /api key not valid/i.test(String(err.message))) throw err;
    }
  }

  // Interactions endpoint as final fallback.
  for (const model of preferred.slice(0, 2)) {
    try {
      const res = await postInteraction({
        model,
        input: 'OK',
        generation_config: { max_output_tokens: 4, thinking_level: 'minimal' },
      }, key, undefined, 6000);
      await res.json();
      useGenerateContentFallback = false;
      if (model !== s.coreModel) Store.updateSettings({ coreModel: model });
      return { ok: true, model, engine: 'interactions', models: models.map(m => m.id) };
    } catch (err) {
      if (!firstErr) firstErr = err;
      if (err.reason === 'API_KEY_INVALID' || /api key not valid/i.test(String(err.message))) throw err;
      if (![400, 404, 429, 503].includes(err.status)) break;
    }
  }

  throw firstErr || new Error('No available Gemini model answered for this key.');
}
