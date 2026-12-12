/**
 * Realtime (Gemini Live) text-to-speech bridge.
 *
 * Chat replies normally use the Gemini TTS endpoint, which has a small free
 * quota and answers 429 once it is used up. This bridge speaks the same text
 * through the realtime voice model instead, so the chat voice is the same
 * JARVIS / MYRAA voice as a live call and never goes silent.
 */

import { Store, resolveVoiceName } from './store.js?v=2026-12-12-9';
import { AudioEngine } from './audio.js?v=2026-12-12-9';
import { cleanApiKey } from './gemini-engine.js?v=2026-12-12-9';

const WS_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const CONNECT_TIMEOUT_MS = 9000;
const UTTERANCE_TIMEOUT_MS = 30000;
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
        temperature: 0,
      },
      systemInstruction: { parts: [{ text: SYSTEM }] },
    }
  };
}

function modelCandidates(preferred) {
  const list = [preferred, 'gemini-3.1-flash-live-preview', 'gemini-2.5-flash-live'];
  return list.filter((v, i, a) => v && a.indexOf(v) === i);
}

class LiveTtsBridge {
  constructor() {
    this.ws = null;
    this.ready = false;
    this.model = '';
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
    if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN) return true;
    if (this._connecting) return this._connecting;

    const s = this.getSettings();
    const key = cleanApiKey(s.apiKey);
    if (!key) throw new Error('No Gemini API key.');

    this._connecting = (async () => {
      const voice = resolveVoiceName(s);
      let lastErr = null;
      for (const model of modelCandidates(s.liveModel)) {
        try {
          await this._open(model, voice, key);
          this.model = model;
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
              AudioEngine.enqueuePcmBase64(part.inlineData.data, 24000);
            }
          }
        }
        if (sc.turnComplete && this._current) {
          this._current.turnDone = true;
          this._current.resolve();
        }
      };
    });
  }

  async speak(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    this._queue.push(clean);
    if (!this._busy) this._drain().catch(() => {});
    // Wait for this particular text to be spoken (best effort; callers do not
    // need exact timing, they only need to know it started).
    return new Promise((resolve) => {
      this._waiters = this._waiters || [];
      this._waiters.push(resolve);
    });
  }

  async _drain() {
    this._busy = true;
    clearTimeout(this._idleTimer);
    try { await AudioEngine.unlock(); } catch {}
    while (this._queue.length) {
      const text = this._queue.shift();
      try {
        await this._connect();
        const turn = this._speakOne(text);
        this._current = turn;
        await turn.promise;
      } catch (err) {
        // Drop the rest: the caller falls back to another voice.
        this._queue.length = 0;
        this.close();
        this._flushWaiters(99);
        this._busy = false;
        throw err;
      }
      this._flushWaiters(1);
    }
    this._busy = false;
    this._current = null;
    this._setIdleClose();
  }

  _speakOne(text) {
    let settle;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      settle = resolve;
      rejectFn = reject;
    });
    const turn = { promise, resolve: () => {}, reject: () => {} };
    turn.resolve = () => {
      clearTimeout(timer);
      const run = async () => {
        // Let the queued PCM actually play before the next sentence.
        const end = Date.now() + 12000;
        while (AudioEngine.isPlaying() && Date.now() < end) {
          await new Promise(r => setTimeout(r, 100));
        }
        settle();
      };
      run();
    };
    turn.reject = (err) => { clearTimeout(timer); rejectFn(err); };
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

  _flushWaiters(count = 1) {
    const list = this._waiters || [];
    for (let i = 0; i < count && list.length; i++) {
      try { list.shift()(); } catch {}
    }
  }

  close() {
    this._closedByUs = true;
    clearTimeout(this._idleTimer);
    this.ready = false;
    this._queue.length = 0;
    if (this.ws) {
      try { this.ws.close(1000, 'Idle'); } catch {}
      this.ws = null;
    }
    this._flushWaiters(99);
    this._busy = false;
    this._current = null;
  }

  stop() {
    this.close();
    AudioEngine.interruptPlayback();
  }
}

export const LiveTts = new LiveTtsBridge();
