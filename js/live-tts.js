/**
 * Realtime (Gemini Live) text-to-speech bridge.
 *
 * Chat replies normally use the Gemini TTS endpoint, which has a small free
 * quota and answers 429 once it is used up. This bridge speaks the same text
 * through the realtime voice model instead, so the chat voice is the same
 * JARVIS / MYRAA voice as a live call and never goes silent.
 */

import { Store, resolveVoiceName } from './store.js?v=2026-12-14-19';
import { AudioEngine } from './audio.js?v=2026-12-14-19';
import { cleanApiKey } from './gemini-engine.js?v=2026-12-14-19';

const WS_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const CONNECT_TIMEOUT_MS = 6500;
const UTTERANCE_TIMEOUT_MS = 22000;
const IDLE_CLOSE_MS = 90000;

const SYSTEM = 'You are a speech engine. Read the text the user sends aloud exactly as written. '
  + 'Never answer the text, never add or remove words, never explain anything.';

function buildSetup(model, voice) {
  return {
    setup: {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } }
        },
      },
      systemInstruction: { parts: [{ text: SYSTEM }] },
    }
  };
}

function modelCandidates(preferred) {
  const list = [preferred, 'gemini-3.8-live', 'gemini-3.1-flash-live-preview'];
  return list.filter((v, i, a) => v && v !== 'gemini-2.5-flash-live' && a.indexOf(v) === i);
}

class LiveTtsBridge {
  constructor() {
    this.ws = null;
    this.ready = false;
    this.model = '';
    this.voice = '';
    this._connecting = null;
    this._queue = [];
    this._busy = false;
    this._current = null;
    this._idleTimer = null;
    this._closedByUs = false;
  }

  getSettings() {
    return Store.getSettings();
  }

  _setIdleClose() {
    clearTimeout(this._idleTimer);
    if (!this.ready || this._busy) return;
    this._idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
  }

  async _connect() {
    const s = this.getSettings();
    const voice = resolveVoiceName(s);
    if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN && this.voice === voice) return true;
    if (this.ws && this.voice !== voice) {
      try { this.ws.close(1000, 'Voice changed'); } catch {}
      this.ws = null;
      this.ready = false;
    }
    if (this._connecting) return this._connecting;

    const key = cleanApiKey(s.apiKey);
    if (!key) throw new Error('No Gemini API key.');

    this._connecting = (async () => {
      let lastErr = null;
      for (const model of modelCandidates(s.liveModel)) {
        try {
          await this._open(model, voice, key);
          this.model = model;
          this.voice = voice;
          return true;
        } catch (err) {
          lastErr = err;
          // Quota / permission / timeout problems will not improve on another model.
          if (/quota|rate limit|exceeded|permission|api key|timed out/i.test(String(err?.message || err))) break;
        }
      }
      throw lastErr || new Error('Realtime voice unavailable.');
    })();

    try {
      return await this._connecting;
    } finally {
      this._connecting = null;
    }
  }

  _open(model, voice, key) {
    return new Promise((resolve, reject) => {
      this._closedByUs = false;
      this.ready = false;
      const ws = new WebSocket(`${WS_ENDPOINT}?key=${encodeURIComponent(key)}`);
      this.ws = ws;
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        fn(value);
      };
      const watchdog = setTimeout(() => {
        try { ws.close(); } catch {}
        done(reject, new Error('Realtime voice setup timed out.'));
      }, CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        try { ws.send(JSON.stringify(buildSetup(model, voice))); } catch (e) { done(reject, e); }
      };
      ws.onerror = () => done(reject, new Error('Realtime voice connection failed.'));
      ws.onclose = (ev) => {
        const wasReady = this.ready;
        this.ready = false;
        this.ws = null;
        const reason = ev.reason || `Connection closed (${ev.code})`;
        if (!settled) done(reject, new Error(reason));
        if (wasReady && !this._closedByUs && this._current) {
          this._current.reject(new Error(reason));
        }
      };
      ws.onmessage = async (ev) => {
        let msg;
        try {
          const raw = typeof ev.data === 'string' ? ev.data : await ev.data.text();
          msg = JSON.parse(raw);
        } catch { return; }

        if (msg.error) {
          const text = msg.error.message || msg.error.status || 'Realtime voice error';
          if (!settled) done(reject, new Error(text));
          else if (this._current) this._current.reject(new Error(text));
          return;
        }

        if (msg.setupComplete) {
          this.ready = true;
          done(resolve, true);
          this._setIdleClose();
          return;
        }

        const sc = msg.serverContent;
        if (!sc) return;
        if (sc.interrupted) {
          AudioEngine.interruptPlayback();
          if (this._current) this._current.resolve();
        }
        if (sc.modelTurn?.parts) {
          for (const part of sc.modelTurn.parts) {
            if (part.inlineData?.data) {
              const cur = this._current;
              AudioEngine.enqueuePcmBase64(part.inlineData.data, 24000, (info) => {
                if (!cur) return;
                cur.totalDurationMs += info.durationMs || 0;
                if (!cur.started) {
                  cur.started = true;
                  if (typeof cur.onAudioStart === 'function') {
                    try { cur.onAudioStart(info); } catch {}
                  }
                }
              });
            }
          }
        }
        if (sc.turnComplete && this._current) {
          this._current.turnDone = true;
          this._current.resolve(this._current.totalDurationMs);
        }
      };
    });
  }

  preconnect() {
    this._connect().catch(() => {});
  }

  speak(text, opts = {}) {
    const clean = String(text || '').trim();
    if (!clean) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this._queue.push({ text: clean, opts, resolve, reject });
      if (!this._busy) this._drain();
    });
  }

  async _drain() {
    this._busy = true;
    clearTimeout(this._idleTimer);
    try { await AudioEngine.unlock(); } catch {}
    while (this._queue.length) {
      const item = this._queue.shift();
      try {
        await this._connect();
        const turn = this._speakOne(item.text, item.opts);
        this._current = turn;
        const dur = await turn.promise;
        try { item.resolve(dur); } catch {}
      } catch (err) {
        this.close();
        try { item.reject(err); } catch {}
        while (this._queue.length) {
          const rest = this._queue.shift();
          try { rest.reject(err); } catch {}
        }
        this._busy = false;
        return;
      }
    }
    this._busy = false;
    this._current = null;
    this._setIdleClose();
  }

  _speakOne(text, opts = {}) {
    let settle;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      settle = resolve;
      rejectFn = reject;
    });
    const turn = {
      promise,
      started: false,
      totalDurationMs: 0,
      onAudioStart: opts.onAudioStart || null,
      resolve: (dur) => { clearTimeout(timer); settle(dur); },
      reject: (err) => { clearTimeout(timer); rejectFn(err); }
    };
    const timer = setTimeout(() => turn.reject(new Error('Realtime voice timed out.')), UTTERANCE_TIMEOUT_MS);

    try {
      this.ws.send(JSON.stringify({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text }] }],
          turnComplete: true,
        }
      }));
    } catch (err) {
      turn.reject(err);
    }
    return turn;
  }

  close() {
    this._closedByUs = true;
    clearTimeout(this._idleTimer);
    this.ready = false;
    while (this._queue.length) {
      const item = this._queue.shift();
      try { item.resolve(0); } catch {}
    }
    if (this.ws) {
      try { this.ws.close(1000, 'Idle'); } catch {}
      this.ws = null;
    }
    this._busy = false;
    this._current = null;
  }

  stop() {
    this.close();
    AudioEngine.interruptPlayback();
  }
}

export const LiveTts = new LiveTtsBridge();
