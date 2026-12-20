/**
 * Gemini Live API WebSocket voice agent.
 * - Resolves a live model that this API key actually exposes
 * - Reports every setup/socket error to the UI (never fails silently)
 * - Streams 16 kHz PCM mic audio and 24 kHz PCM playback with barge-in
 */

import { Store, AGENT_MODES, resolveVoiceName } from './store.js?v=2026-12-20-20';
import { AudioEngine } from './audio.js?v=2026-12-20-20';
import { getLiveTools, executeTool } from './tools.js?v=2026-12-20-20';
import { ToolServer } from './tool-server.js?v=2026-12-20-20';
import { cleanApiKey, listModels } from './gemini-engine.js?v=2026-12-20-20';

// Installed tool skills are exposed to live voice/chat the same way as the text engine.
function installedToolBlock(maxChars = 9000) {
  try {
    const text = ToolServer.buildSkillPromptBlock?.() || '';
    return text ? '\n' + String(text).slice(0, maxChars) : '';
  } catch { return ''; }
}

const WS_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const SETUP_TIMEOUT_MS = 7000;

// Some live models reject optional setup fields. If a setup message with
// them is refused, retry the same model with a minimal setup.
const SETUP_FIELD_RE = /unknown name|unrecognized|not a valid|invalid .*field|field .*invalid|thinkingConfig|thinking_level|inputAudioTranscription|outputAudioTranscription|realtimeInputConfig|languageCode/i;

const LIVE_PREFERENCE = [
  'gemini-3.8-live',
  'gemini-3.1-flash-live-preview',
  'gemini-4-live',
];

// Builds the Live setup message. `attempt.reduced` drops the optional
// language/thinking/VAD/transcription fields (used as a fallback when the
// model rejects them).
function buildLiveSetup(model, attempt, chatMode = false) {
  const s = Store.getSettings();
  const code = liveLanguageCode();
  const setup = {
    setup: {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
      },
      systemInstruction: {
        parts: [{ text: chatMode ? buildChatInstruction() : buildLiveInstruction() }]
      },
      tools: getLiveTools(!!s.googleSearch && !liveSearchBlocked && attempt.useSearch !== false),
    }
  };
  if (!attempt.reduced) {
    const speechConfig = {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: resolveVoiceName(s) }
      }
    };
    // Pin the spoken language so the voice stops drifting between
    // Bangla and English mid-sentence.
    if (code) speechConfig.languageCode = code;

    setup.setup.generationConfig.speechConfig = speechConfig;
    // thinkingConfig is unsupported on gemini-3.8-live; omit there so setup succeeds on first try.
    if (!/gemini-3\.8-live/.test(model)) {
      setup.setup.generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
    }
    setup.setup.inputAudioTranscription = { languageCodes: liveTranscriptionLanguages() };
    setup.setup.outputAudioTranscription = { languageCodes: liveTranscriptionLanguages() };
    setup.setup.realtimeInputConfig = {
      automaticActivityDetection: {
        // HIGH start & end sensitivity + 420ms silence gives fast replies as soon as speech ends.
        startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
        endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
        prefixPaddingMs: 320,
        silenceDurationMs: 420,
      }
    };
  } else {
    // Minimal setup: keep the persona voice and (for typed chat) the output
    // transcript, and drop only the optional fields models often reject
    // (language pin, thinking, VAD and input transcription).
    setup.setup.generationConfig.speechConfig = {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: resolveVoiceName(s) }
      }
    };
    if (chatMode) {
      setup.setup.outputAudioTranscription = { languageCodes: liveTranscriptionLanguages() };
    }
  }
  return setup;
}

// A free-tier key can expose the live model but have zero quota for Google
// Search grounding, which makes the setup message fail with 1011/quota. Drop
// search for the session instead of killing the call.
let liveSearchBlocked = false;

function liveLanguageCode() {
  const lang = Store.getSettings().lang;
  if (lang === 'bn') return 'bn-BD';
  if (lang === 'en') return 'en-US';
  return '';
}

// Transcription hint list: include bn-BD, bn-IN, and en-US so Bangladeshi
// Bangla and technical English terms are both transcribed accurately.
function liveTranscriptionLanguages() {
  const lang = Store.getSettings().lang;
  if (lang === 'bn') return ['bn-BD', 'bn-IN', 'en-US'];
  if (lang === 'en') return ['en-US'];
  return ['bn-BD', 'bn-IN', 'en-US'];
}

function buildLiveInstruction() {
  const s = Store.getSettings();
  const mode = AGENT_MODES[s.agentMode] || AGENT_MODES.assistant;
  const langRule = s.lang === 'en'
    ? 'LANGUAGE LOCK: speak only clear English, even if the user speaks Bangla. Never answer in Bangla.'
    : s.lang === 'auto'
      ? 'LANGUAGE RULE: match the language of the user\'s last sentence, and never mix two languages inside one sentence.'
      : 'LANGUAGE LOCK: speak only clear, natural Bangla (bn-IN), even if the user speaks English. Never switch to English and never mix English words into a Bangla sentence.';
  const userTitle = String(s.userTitle || '').trim();
  const userRule = userTitle
    ? `Call the user "${userTitle}" naturally when appropriate. Do not replace it with Sir unless "${userTitle}" is Sir.`
    : 'Do not use Sir/Boss by default; address the user naturally without a forced title.';

  const mems = Store.getMemories();
  const memBlock = mems.length
    ? '\nKnown user memories:\n' + mems.slice(0, 12).map(m => `- ${m.key}: ${m.value}`).join('\n')
    : '';

  return `${mode.prompt}\nYou are in LIVE VOICE CALL mode. Speak naturally and clearly. Reply length: a greeting or small talk gets one short friendly sentence (never a single echoed word); a normal answer is one or two short sentences. Detail only when the user asks. No long greeting, no filler, no follow-up questions. Never read lists or markdown aloud. ${langRule} ${userRule}\nGREETING RULE: If user says hello/hi/hey/হ্যালো/হাই, reply with hello/hi in the same language. Never reply with "নমস্কার".\nAPP KNOWLEDGE: you run inside this JARVIS app and know its settings: models, voice persona (JARVIS / MYRAA / ARLO / FINN), language lock, auto-speak, speech recognition, Google Search, cloud sync, tasks and memory, Terminal/Browser/Storage tools (Storage has mobile files and Google Drive), user name/title setting, and the telemetry cards. Explain them accurately and briefly.\nIf a spoken word is unclear, ask a one-line clarification instead of guessing. Never invent facts. Stay on the user's task. Current local time: ${new Date().toString()}.${memBlock}${installedToolBlock()}`;
}

function buildChatInstruction() {
  const s = Store.getSettings();
  const mode = AGENT_MODES[s.agentMode] || AGENT_MODES.assistant;
  const langRule = s.lang === 'en'
    ? 'LANGUAGE LOCK: answer only in clear English, even if the user writes Bangla. Never answer in Bangla.'
    : s.lang === 'auto'
      ? 'LANGUAGE RULE: answer in the same language as the user\'s message. Never mix two languages in one sentence.'
      : 'LANGUAGE LOCK: answer only in clear, natural Bangla (Bengali script), even if the user writes English. Never answer in English and never write Bangla in Latin letters.';
  const userTitle = String(s.userTitle || '').trim();
  const userRule = userTitle
    ? `Call the user "${userTitle}" naturally when appropriate. Do not replace it with Sir unless "${userTitle}" is Sir.`
    : 'Do not use Sir/Boss by default; address the user naturally without a forced title.';

  const mems = Store.getMemories();
  const memBlock = mems.length
    ? '\nKnown user memories:\n' + mems.slice(0, 12).map(m => `- ${m.key}: ${m.value}`).join('\n')
    : '';

  return `${mode.prompt}
You are replying to a typed chat message. Reply length: a greeting or small talk gets one short friendly sentence (never a single echoed word); a normal answer is one or two short sentences; a task report is at most 3 short lines. Detail only when the user explicitly asks. No long greeting, no filler, no repeating the question, no extra suggestions, no offers of help. Never invent facts; if you are unsure, say so plainly. Stay strictly on the user's task.
Greeting rule: for hello/hi/hey/হ্যালো/হাই reply with hello/hi in same language. Never reply with "নমস্কার".
The reply is spoken aloud at the same time, so write clean, natural sentences (no markdown tables, no code blocks in normal answers).
APP KNOWLEDGE: you run inside this JARVIS app and know its settings and tools (models, JARVIS/MYRAA/ARLO/FINN voices, language lock, auto-speak, speech recognition, Google Search, cloud sync, tasks and memory, Terminal/Browser/Storage, user name/title setting, telemetry cards). Explain them accurately and briefly; never claim a feature that is not real.
${langRule} ${userRule}
Current local time: ${new Date().toString()}.${memBlock}${installedToolBlock()}`;
}

async function resolveLiveModel(preferred) {
  const list = await listModels().catch(() => []);
  const liveIds = list
    .filter(m => (m.methods || []).includes('bidiGenerateContent'))
    .map(m => m.id);
  if (!liveIds.length) return preferred || LIVE_PREFERENCE[0];
  if (liveIds.includes(preferred)) return preferred;
  for (const id of LIVE_PREFERENCE) {
    if (liveIds.includes(id)) return id;
  }
  return liveIds.find(id => /live/.test(id) && !/translate/.test(id)) || preferred || LIVE_PREFERENCE[0];
}

function isModelProblem(err) {
  const m = String(err?.message || err || '');
  return /not found|not supported|does not exist|unsupported|permission|invalid model|model/i.test(m)
    && !/api key/i.test(m);
}

export class GeminiLiveSession {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.chatMode = !!callbacks.chatMode;
    this.ws = null;
    this.ready = false;
    this.closed = false;
    this.micActive = false;
    this.model = '';
    this.activeState = 'idle';
    this.muteTurnAudio = false;
    this._turnActive = false;
    this._idleUnsub = null;
    this._lastOutputAt = 0;
  }

  _setState(st) {
    this.activeState = st;
    if (this.cb.onState) this.cb.onState(st);
  }

  _fail(message) {
    if (this.cb.onError) this.cb.onError(message);
  }

  async _openSocket(url, attempt = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        fn(value);
      };
      // 4-series models can hang on a free key; fail them over quickly.
      const setupMs = /^gemini-4/.test(this.model) ? 9000 : SETUP_TIMEOUT_MS;
      const watchdog = setTimeout(() => {
        finish(reject, new Error('Gemini Live setup timed out. Model or network unreachable.'));
      }, setupMs);

      this.ws.onopen = () => {
        this.ws.send(JSON.stringify(buildLiveSetup(this.model, attempt, this.chatMode)));
      };

      this.ws.onerror = () => {
        finish(reject, new Error('Could not connect to Gemini Live. Check your internet connection and API key.'));
      };

      this.ws.onclose = (ev) => {
        const reason = ev.reason || (ev.code === 1006
          ? 'Connection closed abnormally (API key, model access or network)'
          : `Connection closed (${ev.code})`);
        // While a fallback model is being tried the socket closing is expected:
        // report it only when a working session drops.
        if (!this.closed && this.ready) {
          this.closed = true;
          this.ready = false;
          this._fail(reason);
        }
        finish(reject, new Error(reason));
      };

      this.ws.onmessage = async (ev) => {
        let msg;
        try {
          const raw = typeof ev.data === 'string' ? ev.data : await ev.data.text();
          msg = JSON.parse(raw);
        } catch {
          return;
        }

        if (msg.error) {
          const text = msg.error.message || msg.error.status || 'Gemini Live server error';
          if (!settled) finish(reject, new Error(text));
          else this._fail('Gemini Live: ' + text);
          return;
        }

        if (msg.setupComplete) {
          this.ready = true;
          finish(resolve);
          this._setState('listening');
          return;
        }

        try {
          await this._handleMessage(msg);
        } catch (err) {
          if (this.cb.onLog) this.cb.onLog('Live message error: ' + err.message, 'err');
        }
      };
    });
  }

  async start(opts = {}) {
    const wantMic = opts.mic !== false;
    const s = Store.getSettings();
    const apiKey = cleanApiKey(s.apiKey);
    if (!apiKey) throw new Error('No Gemini API key. Open Settings and add your key.');

    if (wantMic && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
      throw new Error('Microphone is not available in this browser context. Open the app over HTTPS.');
    }

    AudioEngine.unlock();
    this.closed = false;
    this.ready = false;
    this.micActive = false;
    this._setState('connecting');

    // Connect directly to preferred live model first (skip slow listModels() round-trip).
    const preferred = s.liveModel || LIVE_PREFERENCE[0];
    const candidates = [preferred, ...LIVE_PREFERENCE.filter(id => id !== preferred)].slice(0, 3);
    const wantSearch = !!s.googleSearch && !liveSearchBlocked;
    const attempts = [];
    for (const model of candidates) {
      attempts.push({ model, useSearch: wantSearch, reduced: false });
      // Same model, search off: keys with no grounding quota still get voice.
      if (wantSearch) attempts.push({ model, useSearch: false, reduced: false });
    }
    let lastErr = null;
    let connected = false;

    // Index-based loop: when a model rejects the optional setup fields we
    // set attempt.reduced = true on that same attempt so it is retried
    // immediately with a minimal setup.
    let attemptIdx = 0;
    while (attemptIdx < attempts.length) {
      const attempt = attempts[attemptIdx];
      const model = attempt.model;
      this.model = model;
      this.closed = false;
      this.ready = false;
      const url = `${WS_ENDPOINT}?key=${encodeURIComponent(apiKey)}`;
      this.ws = new WebSocket(url);
      try {
        await this._openSocket(url, attempt);
        connected = true;
        break;
      } catch (err) {
        lastErr = err;
        if (this.ws) {
          try { this.ws.close(1000, 'Retrying'); } catch { /* ignore */ }
          this.ws = null;
        }
        const quotaErr = /quota|rate limit|exceeded|limit/i.test(String(err?.message || err));
        if (attempt.useSearch && quotaErr) {
          liveSearchBlocked = true;
          if (this.cb.onLog) this.cb.onLog('[SYS] Google Search quota unavailable — starting live without search', 'warn');
          attemptIdx++;
          continue;
        }
        // A quota error on a paid-only live model must not end the call:
        // move on to the next (free-safe) live model.
        if (quotaErr) {
          attemptIdx++;
          continue;
        }
        // The model rejected one of the optional setup fields: retry the
        // same model with a minimal setup (no thinking/language/VAD config).
        if (SETUP_FIELD_RE.test(String(err?.message || '')) && !attempt.reduced) {
          attempt.reduced = true;
          continue;
        }
        if (!isModelProblem(err)) break;
        if (this.cb.onLog) this.cb.onLog(`[SYS] ${model} unavailable → next live model`, 'warn');
        attemptIdx++;
      }
      attemptIdx++;
    }

    if (!connected) {
      await this.stop();
      throw lastErr || new Error('Gemini Live connect failed.');
    }

    if (this.model !== s.liveModel) {
      Store.updateSettings({ liveModel: this.model });
      if (this.cb.onLog) this.cb.onLog(`[SYS] LIVE MODEL → ${this.model.toUpperCase()}`, 'ok');
    }

    // Mic starts only after the model accepted the setup message, so a model
    // error no longer leaves the call stuck with the microphone off.
    if (!this._idleUnsub) {
      this._idleUnsub = AudioEngine.onPlaybackIdle(() => {
        this._lastOutputAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      });
    }

    if (wantMic) {
      try {
        await AudioEngine.startMicStream((b64) => {
          if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
          // Half-duplex: while the phone speaker is playing, the mic would pick
          // up JARVIS itself and the server cut/replied to its own voice
          // (garbled Bangla+English). Keep the mic open only in the gaps.
          const nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
          if (AudioEngine.isPlaying() || nowMs - this._lastOutputAt < 260) return;
          this.ws.send(JSON.stringify({
            realtimeInput: {
              audio: {
                data: b64,
                mimeType: 'audio/pcm;rate=16000'
              }
            }
          }));
        });
        this.micActive = true;
        if (this.cb.onMicActive) this.cb.onMicActive(true);
      } catch (err) {
        await this.stop();
        throw err;
      }
    }
  }

  async _handleMessage(msg) {
    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) {
        // Keep the rest of the interrupted turn muted: a local tap on the
        // stop control must actually stop the speech, not resume it when
        // the turn's remaining chunks arrive.
        if (this._turnActive) this.muteTurnAudio = true;
        AudioEngine.interruptPlayback();
        this._setState('listening');
        if (this.cb.onInterrupted) this.cb.onInterrupted();
      }

      if (sc.interimInputTranscription?.text) {
        if (this.cb.onUserInterim) this.cb.onUserInterim(sc.interimInputTranscription.text);
      }
      if (sc.inputTranscription?.text) {
        if (this.cb.onUserTranscript) this.cb.onUserTranscript(sc.inputTranscription.text);
      }
      if (sc.outputTranscription?.text) {
        if (this.cb.onAiTranscript) this.cb.onAiTranscript(sc.outputTranscription.text);
      }

      if (sc.modelTurn?.parts) {
        this._turnActive = true;
        for (const part of sc.modelTurn.parts) {
          if (part.inlineData?.data) {
            if (this.muteTurnAudio) continue;
            this._setState('speaking');
            AudioEngine.enqueuePcmBase64(part.inlineData.data, 24000);
          } else if (part.text && this.cb.onAiText) {
            this.cb.onAiText(part.text);
          }
        }
      }

      if (sc.turnComplete) {
        this.muteTurnAudio = false;
        this._turnActive = false;
        if (this.cb.onTurnComplete) this.cb.onTurnComplete();
        if (!AudioEngine.isPlaying()) this._setState('listening');
      }
    }

    if (msg.toolCall?.functionCalls) {
      const responses = [];
      for (const fc of msg.toolCall.functionCalls) {
        if (this.cb.onToolEvent) this.cb.onToolEvent({ phase: 'start', name: fc.name, args: fc.args || {} });
        const result = await executeTool(fc.name, fc.args || {}, {
          onLog: this.cb.onLog,
          onTimerDone: this.cb.onTimerDone,
        });
        if (this.cb.onToolEvent) this.cb.onToolEvent({ phase: 'done', name: fc.name, result });
        responses.push({
          id: fc.id,
          name: fc.name,
          response: { result }
        });
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({
          toolResponse: { functionResponses: responses }
        }));
      }
    }
  }

  sendText(text) {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      }
    }));
    return true;
  }

  // Typed chat turn: audio and text come back from the same realtime model,
  // so the reply is spoken while the transcript appears in the chat.
  sendChatTurn(text, historyTurns = []) {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const turns = Array.isArray(historyTurns) && historyTurns.length
      ? [...historyTurns, { role: 'user', parts: [{ text }] }]
      : [{ role: 'user', parts: [{ text }] }];
    this.ws.send(JSON.stringify({
      clientContent: { turns, turnComplete: true }
    }));
    return true;
  }

  interrupt() {
    // Stop the current reply locally and swallow any audio still on its way,
    // so the voice does not restart a moment later. If no turn has started
    // yet (e.g. the model is still thinking), do not mute the first turn.
    if (this._turnActive) this.muteTurnAudio = true;
    AudioEngine.interruptPlayback();
    this._setState('listening');
  }

  async stop() {
    this.closed = true;
    this.ready = false;
    this.micActive = false;
    this.muteTurnAudio = false;
    if (this._idleUnsub) {
      try { this._idleUnsub(); } catch { /* ignore */ }
      this._idleUnsub = null;
    }
    AudioEngine.interruptPlayback();
    await AudioEngine.stopMicStream();
    if (this.ws) {
      try { this.ws.close(1000, 'Session ended'); } catch { /* ignore */ }
      this.ws = null;
    }
    this._setState('idle');
  }
}
