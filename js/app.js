/**
 * Main UI & Controller for JARVIS AI Agent App.
 */

import {
  Store, CORE_MODELS, LIVE_MODELS, TTS_MODELS, VOICE_PERSONAS, AGENT_MODES
} from './store.js?v=2026-12-21-23';
import { AudioEngine } from './audio.js?v=2026-12-21-23';
import { GeminiLiveSession } from './gemini-live.js?v=2026-12-21-23';
import { LiveTts } from './live-tts.js?v=2026-12-21-23';
import {
  runAgentTurn, GeminiTTS, transcribeWithGemini, testGeminiConnection, friendlyApiError, cleanApiKey
} from './gemini-engine.js?v=2026-12-21-23';
import { HUD } from './hud.js?v=2026-12-21-23';
import { Auth } from './auth.js?v=2026-12-21-23';
import { VoiceID } from './voice-id.js?v=2026-12-21-23';
import { Vault, formatBytes } from './vault.js?v=2026-12-21-23';
import { Drive } from './drive.js?v=2026-12-21-23';
import { ToolServer } from './tool-server.js?v=2026-12-21-23';

const $ = (id) => document.getElementById(id);

let liveSession = null;
let chatLive = null;
let chatLiveReady = null;
let chatLiveSessionId = '';
let chatLiveHooks = null;
let chatLiveText = '';
let chatLiveTools = [];
let chatLiveResolve = null;
let chatLiveReject = null;
let chatLiveTimer = null;
let chatLivePrimed = false;
let chatLiveAudioPlayed = false;
let chatLiveTextSource = '';
let chatLiveCfg = { voicePersona: Store.getSettings().voicePersona, lang: Store.getSettings().lang };
// After a realtime connect failure, skip reconnecting for a short while so
// replies stay instant via the fast text path instead of waiting each time.
let chatLiveBlockedUntil = 0;
let wavRecorder = null;
let isRecordingClip = false;
let isChatBusy = false;
let currentAbortCtrl = null;
let orbRaf = null;
let activeDrawerTab = 'sessions';
let apiTestBanner = { msg: '', cls: '' };

/* ===== SCREEN NAVIGATION ===== */
function openPane(id) {
  const el = $(id);
  if (!el) return;
  el.classList.add('open');
  el.setAttribute('aria-hidden', 'false');
  document.documentElement.classList.add('lock');
}

function closePane(id) {
  const el = $(id);
  if (!el) return;
  el.classList.remove('open');
  el.setAttribute('aria-hidden', 'true');
  if (!document.querySelector('.screen-pane.open')) {
    document.documentElement.classList.remove('lock');
  }
}

/* ===== SMALL UI HELPERS ===== */
let toastTimer = null;
function toast(msg, ms = 4200) {
  let el = document.getElementById('jarvisToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'jarvisToast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function showNote(msg, isErr = false) {
  const banner = $('chatBanner');
  const txt = $('chatBannerTxt');
  if (!banner || !txt) return;
  txt.textContent = msg;
  banner.className = 'banner show' + (isErr ? ' err' : '');
}

/* ===== TOAST / TIMER ALERT ===== */
function handleTimerDone({ label, seconds }) {
  HUD.log(`TIMER COMPLETE (${seconds}s): ${label}`, 'ok');
  AudioEngine.playChime(880, 0.18, Store.getSettings().uiSound);
  const msg = `Reminder: ${label} timer is complete.`;
  Store.addMessage({ role: 'assistant', text: msg });
  renderChatMessages();
  if (Store.getSettings().autoSpeak && Store.getSettings().apiKey) {
    GeminiTTS.enqueue(msg);
  }
}

/* ===== RENDER MODE SWITCHERS ===== */
function renderModes() {
  const active = Store.getSettings().agentMode;
  const html = Object.values(AGENT_MODES).map(m =>
    `<button type="button" class="mode-pill${m.id === active ? ' active' : ''}" data-mode="${m.id}"><span class="dot"></span>${m.label}</button>`
  ).join('');
  if ($('hudModes')) $('hudModes').innerHTML = html;

  const chatHtml = Object.values(AGENT_MODES).map(m =>
    `<button type="button" class="${m.id === active ? 'active' : ''}" data-mode="${m.id}">${m.label}</button>`
  ).join('');
  if ($('chatModes')) $('chatModes').innerHTML = chatHtml;
}

/* ===== RENDER EXECUTION LOG ===== */
function renderExecLog() {
  const list = Store.getExecLog();
  const countEl = $('execCount');
  const box = $('execList');
  if (countEl) countEl.textContent = String(list.length);
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<div class="exec-item"><span class="etitle">No agent actions yet</span><span class="emeta">IDLE</span></div>';
    return;
  }
  box.innerHTML = list.slice(0, 15).map(item => {
    const meta = item.status === 'running' ? 'RUNNING…' : (item.ms != null ? `${item.ms}ms` : item.status.toUpperCase());
    const detail = item.result ? item.result : (item.detail || '');
    return `<div class="exec-item ${item.status}">
      <div><div class="etitle">${escapeHtml(item.title)}</div>${detail ? `<div style="color:var(--muted);font-size:10.5px">${escapeHtml(detail)}</div>` : ''}</div>
      <span class="emeta">${escapeHtml(meta)}</span>
    </div>`;
  }).join('');
}

/* ===== RENDER CHAT ===== */
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(ts) {
  const d = new Date(ts || Date.now());
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function setChatStatus(mode, detail) {
  const line = $('chatStatusLine');
  const lbl = $('chatStatusTxt');
  const banner = $('chatBanner');
  const bannerTxt = $('chatBannerTxt');
  const map = {
    unavailable: { cls: '', txt: 'OFFLINE · NO KEY', banner: 'Add your Gemini API key in Settings to activate JARVIS.' },
    ready: { cls: 'on', txt: `ONLINE · ${Store.getSettings().coreModel.toUpperCase()}` },
    loading: { cls: 'busy', txt: 'AGENT THINKING…' },
    speaking: { cls: 'spk', txt: 'SPEAKING…' },
    recording: { cls: 'err', txt: 'LISTENING (STT)…' },
    error: { cls: 'err', txt: 'ERROR' },
  };
  const cfg = map[mode] || map.ready;
  if (line) line.className = 'st-line ' + cfg.cls;
  if (lbl) lbl.textContent = cfg.txt;
  if (banner && bannerTxt) {
    const msg = mode === 'error' ? (detail || 'Request failed.') : (cfg.banner || '');
    bannerTxt.textContent = msg;
    banner.className = msg ? 'banner show' + (mode === 'error' ? ' err' : '') : 'banner';
  }
  if ($('hudVoiceStat')) {
    $('hudVoiceStat').textContent = liveSession ? 'Live Call' : (mode === 'speaking' ? 'Speaking' : (Store.getSettings().apiKey ? 'Ready' : 'No Key'));
  }
}

function renderChatMessages() {
  const session = Store.getActiveSession();
  const listEl = $('msgList');
  const emptyEl = $('chatEmpty');
  if (!listEl || !emptyEl) return;

  const msgs = session.messages || [];
  emptyEl.hidden = msgs.length > 0;

  listEl.innerHTML = msgs.map(m => {
    const toolsHtml = (m.tools && m.tools.length)
      ? `<div class="tool-pills">${m.tools.map(t =>
          `<span class="tool-pill ${t.status || 'ok'}">${escapeHtml(t.name)}</span>`
        ).join('')}</div>`
      : '';
    const who = m.role === 'user' ? 'YOU' : m.role === 'error' ? 'SYSTEM ERROR' : 'JARVIS';
    const speakBtn = '';
    const retryBtn = (m.role === 'error')
      ? `<button type="button" class="mini-act" data-act="retry" data-id="${m.id}">RETRY</button>`
      : '';
    const displayText = (activeSync && activeSync.id === m.id) ? activeSync.renderer.getDisplayedText() : m.text;
    return `<div class="msg-row ${m.role}" data-id="${m.id}">
      <div class="bub">
        <div class="who"><span>${who}</span><span>${formatTime(m.ts)}</span></div>
        ${toolsHtml}
        <div class="txt">${escapeHtml(displayText)}</div>
        <div class="bub-foot">
          ${speakBtn}
          ${retryBtn}
        </div>
      </div>
    </div>`;
  }).join('');

  listEl.scrollTop = listEl.scrollHeight;
}

function updateChatHeaderControls() {
  const s = Store.getSettings();
  const ttsBtn = $('btnAutoSpeak');
  if (ttsBtn) {
    ttsBtn.classList.toggle('on', !!s.autoSpeak);
    ttsBtn.textContent = s.autoSpeak ? 'VOICE ON' : 'VOICE OFF';
  }
  const sendBtn = $('btnChatSend');
  const inp = $('chatInput');
  if (sendBtn && inp) {
    sendBtn.disabled = isChatBusy || !inp.value.trim();
  }
}

/* ===== REALTIME CHAT (one model: text + voice together) ===== */
function clearChatLiveTurn() {
  clearTimeout(chatLiveTimer);
  chatLiveTimer = null;
  chatLiveResolve = null;
  chatLiveReject = null;
  chatLiveHooks = null;
}

function finishChatLive(err) {
  const resolve = chatLiveResolve;
  const reject = chatLiveReject;
  const text = chatLiveText.trim();
  const tools = [...chatLiveTools];
  clearChatLiveTurn();
  if (err) { if (reject) reject(err); return; }
  if (resolve) resolve({ text, tools });
}

function appendChatLiveText(txt, source) {
  if (!txt) return;
  // Use whichever form the model sends first (text parts or the audio
  // transcript), never both, so the bubble shows the answer once.
  if (chatLiveTextSource && chatLiveTextSource !== source) return;
  chatLiveTextSource = source;
  chatLiveText += txt;
  if (chatLiveHooks?.onTextDelta) chatLiveHooks.onTextDelta(chatLiveText);
  const dots = $('typingRow');
  if (dots) dots.style.display = 'none';
}

function createChatLive() {
  chatLivePrimed = false;
  chatLive = new GeminiLiveSession({
    chatMode: true,
    onState: (st) => {
      if (st === 'speaking') {
        chatLiveAudioPlayed = true;
        setChatStatus('speaking');
      }
      const stopBtn = $('btnStopVoice');
      if (stopBtn) stopBtn.hidden = st !== 'speaking';
    },
    onAiText: (txt) => appendChatLiveText(txt, 'parts'),
    onAiTranscript: (txt) => appendChatLiveText(txt, 'transcript'),
    onTurnComplete: () => finishChatLive(null),
    onInterrupted: () => finishChatLive(null),
    onToolEvent: (ev) => {
      if (ev.phase === 'start') {
        chatLiveTools.push({ name: ev.name, args: ev.args || {}, status: 'running' });
      } else {
        const entry = [...chatLiveTools].reverse().find(x => x.name === ev.name && x.status === 'running');
        if (entry) {
          entry.status = ev.result?.error ? 'err' : 'ok';
          entry.result = ev.result;
        }
      }
      if (chatLiveHooks?.onToolsUpdate) chatLiveHooks.onToolsUpdate([...chatLiveTools]);
    },
    onLog: (line, lvl) => HUD.log(line, lvl),
    onTimerDone: handleTimerDone,
    onError: (msg) => {
      chatLive = null;
      chatLiveReady = null;
      chatLiveBlockedUntil = Date.now() + 45000;
      finishChatLive(new Error(friendlyLiveError(msg)));
    },
  });
}

async function ensureChatLive() {
  const sessionId = Store.getActiveSession().id;
  if (chatLive && chatLiveSessionId !== sessionId) {
    try { await chatLive.stop(); } catch {}
    chatLive = null;
  }
  if (chatLive && chatLive.ready) return chatLive;
  if (chatLiveReady) return chatLiveReady;
  if (!chatLive) {
    createChatLive();
    chatLiveSessionId = sessionId;
  }
  const instance = chatLive;
  chatLiveReady = instance.start({ mic: false })
    .then(() => { chatLiveReady = null; chatLiveBlockedUntil = 0; return instance; })
    .catch((e) => {
      chatLiveReady = null;
      chatLiveBlockedUntil = Date.now() + 45000;
      if (chatLive === instance) chatLive = null;
      throw e;
    });
  return chatLiveReady;
}

function chatHistoryTurns(currentText) {
  let msgs = (Store.getActiveSession().messages || []).filter(m =>
    (m.role === 'user' || m.role === 'assistant') && m.text && m.text !== '…');
  if (msgs.length && msgs[msgs.length - 1].role === 'user' && msgs[msgs.length - 1].text === currentText) {
    msgs = msgs.slice(0, -1);
  }
  msgs = msgs.slice(-8);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs.map(m => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.text }] }));
}

async function runChatLiveTurn(text, hooks) {
  const live = await ensureChatLive();
  chatLiveText = '';
  chatLiveTools = [];
  chatLiveTextSource = '';
  chatLiveAudioPlayed = false;
  chatLiveHooks = hooks;
  // The realtime session keeps its own conversation, so history is sent only
  // when the session is new (restore after reload/reconnect).
  const history = chatLivePrimed ? [] : chatHistoryTurns(text);
  await new Promise((resolve, reject) => {
    chatLiveResolve = resolve;
    chatLiveReject = reject;
    chatLiveTimer = setTimeout(() => {
      try { live.interrupt(); } catch {}
      finishChatLive(new Error('Realtime reply timed out.'));
    }, 60000);
    if (!live.sendChatTurn(text, history)) {
      finishChatLive(new Error('Realtime session not ready.'));
    } else {
      chatLivePrimed = true;
    }
  });
  return { text: chatLiveText.trim(), tools: chatLiveTools, audioPlayed: chatLiveAudioPlayed };
}

let activeSync = null;

function createSyncStreamRenderer(assistantMsgId, autoSpeak) {
  let latestFull = '';
  let revealedLen = 0;
  let activeTimer = null;
  let closed = false;
  const wordSteps = [];

  const paint = (text) => {
    const row = $('msgList')?.querySelector(`[data-id="${assistantMsgId}"] .txt`);
    if (row) {
      row.textContent = text || '…';
      $('msgList').scrollTop = $('msgList').scrollHeight;
    }
  };

  const revealUpTo = (len) => {
    if (closed) return;
    const clamped = Math.min(latestFull.length, Math.max(revealedLen, len));
    if (clamped <= revealedLen && revealedLen > 0) return;
    revealedLen = clamped;
    paint(latestFull.slice(0, revealedLen));
  };

  const revealWordsOver = (startOffset, endOffset, durationMs) => {
    clearInterval(activeTimer);
    activeTimer = null;
    const slice = latestFull.slice(startOffset, endOffset);
    if (!slice) { revealUpTo(endOffset); return; }

    // Collect word-end offsets relative to startOffset
    const ends = [];
    const re = /\S+\s*/g;
    let m;
    while ((m = re.exec(slice)) !== null) {
      ends.push(startOffset + m.index + m[0].length);
    }
    if (!ends.length) ends.push(endOffset);

    // Reveal the first word immediately as the voice begins speaking
    let idx = 0;
    revealUpTo(ends[0]);
    if (ends.length === 1) return;

    const stepMs = Math.max(45, Math.min(280, Math.round((durationMs * 0.9) / ends.length)));
    activeTimer = setInterval(() => {
      if (closed) { clearInterval(activeTimer); activeTimer = null; return; }
      idx++;
      if (idx >= ends.length) {
        clearInterval(activeTimer);
        activeTimer = null;
        revealUpTo(endOffset);
      } else {
        revealUpTo(ends[idx]);
      }
    }, stepMs);
  };

  return {
    getDisplayedText() {
      return autoSpeak ? (latestFull.slice(0, revealedLen) || '…') : (latestFull || '…');
    },
    onDelta(partial) {
      latestFull = String(partial || '');
      if (!autoSpeak) {
        revealedLen = latestFull.length;
        paint(latestFull);
      }
    },
    onSpeakPhrase(rawChunk, startOffset, endOffset) {
      if (!autoSpeak) return;
      let started = false;
      let watchdog = setTimeout(() => {
        if (!started && !closed) {
          started = true;
          revealWordsOver(startOffset, endOffset, Math.max(450, rawChunk.length * 48));
        }
      }, 850);

      const startPhrase = (delayMs, durationMs) => {
        const go = () => {
          if (started || closed) return;
          started = true;
          clearTimeout(watchdog);
          revealWordsOver(startOffset, endOffset, durationMs);
        };
        if (delayMs > 20) setTimeout(go, Math.min(delayMs, 600));
        else go();
      };

      wordSteps.push({ startOffset, endOffset });
      GeminiTTS.enqueue(rawChunk, {
        onStart: (info) => {
          clearTimeout(watchdog);
          startPhrase(info?.delayMs || 0, info?.durationMs || Math.max(500, rawChunk.length * 60));
        },
        onBoundary: (charIndex) => {
          if (closed) return;
          clearTimeout(watchdog);
          started = true;
          clearInterval(activeTimer);
          activeTimer = null;
          const localSlice = latestFull.slice(startOffset, endOffset);
          const rest = localSlice.slice(charIndex);
          const m = rest.match(/^\S*\s*/);
          const wordEnd = startOffset + charIndex + (m ? m[0].length : 1);
          revealUpTo(Math.min(endOffset, wordEnd));
        },
        onEnd: () => {
          clearTimeout(watchdog);
          clearInterval(activeTimer);
          activeTimer = null;
          if (!closed) revealUpTo(endOffset);
        }
      });
    },
    finish(finalText) {
      latestFull = String(finalText || latestFull || '');
      if (!autoSpeak) {
        closed = true;
        clearInterval(activeTimer);
        revealedLen = latestFull.length;
        paint(latestFull);
        return;
      }
      // Text and voice run together. When speech is not actually playing
      // (no voice quota, muted, offline), show the complete reply instead of
      // leaving a half-written line on screen.
      const startedAt = Date.now();
      const ensureFull = setInterval(() => {
        if (closed) { clearInterval(ensureFull); return; }
        if ((!GeminiTTS.running && Date.now() - startedAt > 1500) || Date.now() - startedAt > 12000) {
          clearInterval(ensureFull);
          clearInterval(activeTimer);
          activeTimer = null;
          revealUpTo(latestFull.length);
        }
      }, 500);
    },
    forceComplete() {
      closed = true;
      clearInterval(activeTimer);
      activeTimer = null;
      revealedLen = latestFull.length;
      paint(latestFull);
    }
  };
}

async function submitChatText(rawText) {
  const text = String(rawText || '').trim();
  if (!text || isChatBusy) return;

  // Unlock audio in the user gesture so auto-speak can play later.
  AudioEngine.unlock();
  // Stop any previous TTS so the new reply doesn't overlap.
  GeminiTTS.stop();

  // Simple voice/mic commands work from chat too (not saved as chat messages).
  const low = text.toLowerCase();
  if (low === 'mute' || low === 'mute ai' || low === 'stop voice' || low === 'voice off') {
    micKeepListening = false;
    AudioEngine.setMicMuted(true);
    GeminiTTS.stop();
    try { chatLive?.interrupt(); } catch {}
    AudioEngine.interruptPlayback();
    toast('Muted (mic + AI voice).');
    HUD.log('[CMD] MUTED (mic + AI voice)', 'warn');
    return;
  }
  if (low === 'unmute' || low === 'unmute mic') {
    AudioEngine.setMicMuted(false);
    toast('Mic unmuted.');
    HUD.log('[CMD] MIC UNMUTED', 'ok');
    return;
  }
  if (low === 'mic on') { await toggleHomeMic(); return; }
  if (low === 'mic off') {
    micKeepListening = false;
    stopDictationWatch(); isRecordingClip = false;
    if (AudioEngine.isMicActive()) { await AudioEngine.stopMicStream(); }
    $('btnMicDock')?.classList.remove('live');
    if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
    toast('Mic off.'); HUD.log('[CMD] MIC OFF', 'warn'); return;
  }
  if (low === 'voice on') {
    Store.updateSettings({ autoSpeak: true });
    toast('Auto-speak on.');
    HUD.log('[CMD] AUTO-SPEAK ON', 'ok');
    return;
  }

  const s = Store.getSettings();
  if (!s.apiKey) {
    Store.addMessage({ role: 'user', text });
    Store.addMessage({ role: 'error', text: 'No Gemini API key set. Open Settings and paste your key.' });
    toast('Add a Gemini API key in Settings first.', 6000);
    speakImmediate('No Gemini API key set. Open Settings and paste your key.');
    renderChatMessages();
    setChatStatus('unavailable');
    return;
  }

  AudioEngine.unlock();
  GeminiTTS.stop();

  Store.addMessage({ role: 'user', text });
  isChatBusy = true;
  renderChatMessages();
  updateChatHeaderControls();
  setChatStatus('loading');
  HUD.log(`[RUN] AI PROCESSING (${s.coreModel})`, 'dim');

  const assistantMsg = Store.addMessage({ role: 'assistant', text: '…', tools: [] });
  currentAbortCtrl = new AbortController();
  const syncRenderer = createSyncStreamRenderer(assistantMsg.id, !!s.autoSpeak);
  activeSync = { id: assistantMsg.id, renderer: syncRenderer };

  const hooks = {
    signal: currentAbortCtrl.signal,
    onLog: (line, lvl) => HUD.log(line, lvl),
    onTimerDone: handleTimerDone,
    onTextDelta: (partial) => {
      syncRenderer.onDelta(partial);
      Store.updateMessage(assistantMsg.id, { text: partial });
    },
    onSpeakPhrase: (rawChunk, startOffset, endOffset) => {
      syncRenderer.onSpeakPhrase(rawChunk, startOffset, endOffset);
    },
    onToolsUpdate: (tools) => {
      Store.updateMessage(assistantMsg.id, { tools });
      renderChatMessages();
    },
    onModelSwitch: (model) => {
      const note = `Model switched to ${model.toUpperCase()} (free quota of the previous model was exhausted).`;
      showNote(note);
      toast(note, 6000);
      HUD.log(`[SYS] AUTO MODEL → ${model.toUpperCase()}`, 'warn');
    }
  };

  try {
    // Fast path: direct streaming generateContent/interactions (no live websocket handshake).
    const result = await runAgentTurn(text, hooks);
    syncRenderer.finish(result.text);

    Store.updateMessage(assistantMsg.id, { text: result.text, tools: result.tools });

    isChatBusy = false;
    currentAbortCtrl = null;
    updateChatHeaderControls();
    setChatStatus(AudioEngine.isPlaying() || GeminiTTS.running ? 'speaking' : 'ready');
    HUD.log('[OK] AI RESPONSE COMPLETE', 'ok');
  } catch (err) {
    syncRenderer.forceComplete();
    isChatBusy = false;
    currentAbortCtrl = null;
    const errMsg = friendlyApiError(err);
    const cur = Store.getActiveSession().messages.find(m => m.id === assistantMsg.id);
    if (cur && cur.text === '…') {
      cur.role = 'error';
      cur.text = errMsg;
    } else {
      Store.addMessage({ role: 'error', text: errMsg });
    }
    renderChatMessages();
    updateChatHeaderControls();
    setChatStatus('error', errMsg);
    toast(errMsg, 6500);
    speakImmediate(errMsg);
    HUD.log(`[ERR ${err?.status || 'API'}] ${errMsg}`, 'err');
  }
}

/* ===== CHAT GEMINI STT DICTATION ===== */
let dictationWatch = null;
let dictationStartedAt = 0;

// Voice ID gate for the microphone/STT paths. When Owner Voice Lock is on,
// an unrecognised (or non-owner in Outside Mode) clip is ignored completely:
// no chat message, no spoken answer.
function ownerVoiceGate(clip) {
  const s = Store.getSettings();
  if (!s.ownerLock) return { ok: true, reason: 'off' };
  const profiles = Array.isArray(s.voiceProfiles) ? s.voiceProfiles : [];
  if (!profiles.length) return { ok: true, reason: 'no-profiles' };
  try {
    const res = VoiceID.verifyWav(clip.base64, profiles, { outside: !!s.ownerOutside });
    if (!res.ok) return res;
    const rank = res.best ? res.best.rank : 0;
    // Outside Mode: only the owner (rank 0) is answered.
    if (s.ownerOutside && rank > 0) return { ...res, ok: false, reason: 'not-owner' };
    return res;
  } catch (e) {
    console.warn('voice id failed', e);
    return { ok: true, reason: 'error' };
  }
}

function reportIgnoredVoice(gate) {
  const why = gate.reason === 'not-owner'
    ? 'outside mode: only the owner is answered'
    : gate.reason === 'too-short' ? 'clip too short to verify' : 'voice not recognised';
  HUD.log('[VOICE ID] ignored · ' + why, 'warn');
  if (gate.reason === 'too-short') {
    // Too short to prove identity — ask again rather than answering a
    // possible stranger, but say nothing else.
    toast('Speak a little longer for voice check.');
  } else {
    toast('Voice not recognised — ignored.');
  }
}

function stopDictationWatch() {
  if (dictationWatch) {
    clearInterval(dictationWatch);
    dictationWatch = null;
  }
}

async function finishChatDictation() {
  const btn = $('btnChatMic');
  stopDictationWatch();
  isRecordingClip = false;
  btn?.classList.remove('rec');
  if (!wavRecorder) return;
  setChatStatus('loading');
  HUD.log('[RUN] STT ENGINE PROCESSING', 'dim');
  try {
    const clip = await wavRecorder.stop();
    wavRecorder = null;
    if (clip.durationSec < 0.3) {
      setChatStatus('ready');
      const tooShort = 'Too little speech was detected. Tap and speak again.';
      toast(tooShort);
      speakImmediate(tooShort);
      return;
    }
    const transcript = await transcribeWithGemini(clip.base64, clip.mimeType);
    if (transcript && transcript.trim()) {
      const gate = ownerVoiceGate(clip);
      if (!gate.ok) {
        reportIgnoredVoice(gate);
        setChatStatus('ready');
        return;
      }
      await submitChatText(transcript.trim());
    } else {
      setChatStatus('ready');
      const nothingHeard = "I couldn't hear anything. Move closer to the mic and try again.";
      toast(nothingHeard);
      speakImmediate(nothingHeard);
      HUD.log('[STT] EMPTY TRANSCRIPT', 'warn');
    }
  } catch (err) {
    wavRecorder = null;
    const msg = friendlyApiError(err);
    setChatStatus('error', msg);
    showNote(msg, true);
    HUD.log(`[ERR ${err?.status || 'STT'}] ${msg}`, 'err');
  }
}

async function toggleChatDictation() {
  const btn = $('btnChatMic');
  if (!Store.getSettings().apiKey) {
    openPane('setView');
    toast('Add a Gemini API key in Settings first.');
    return;
  }

  if (isRecordingClip && wavRecorder) {
    await finishChatDictation();
    return;
  }

  try {
    AudioEngine.unlock();
    GeminiTTS.stop();
    AudioEngine.playChime(740, 0.06, Store.getSettings().uiSound);
    // Ask for the microphone permission inside this tap gesture, so the
    // permission sheet appears and the mic is ready for the dictation.
    await AudioEngine.prepareMic();
    wavRecorder = await AudioEngine.startWavRecorder();
    isRecordingClip = true;
    dictationStartedAt = Date.now();
    btn?.classList.add('rec');
    setChatStatus('recording');
    HUD.log('[RUN] STT MIC CAPTURE ACTIVE (speak now)', 'dim');

    // Auto-stop: 1.6s of silence after you spoke, or 25s max.
    let loudAt = Date.now();
    let heard = false;
    stopDictationWatch();
    dictationWatch = setInterval(() => {
      if (!isRecordingClip) { stopDictationWatch(); return; }
      const amp = AudioEngine.getMicAmplitude();
      if (amp > 0.05) { loudAt = Date.now(); heard = true; }
      const silentFor = Date.now() - loudAt;
      const total = Date.now() - dictationStartedAt;
      if ((heard && silentFor > 650 && total > 500) || (!heard && total > 6000) || total > 25000) {
        finishChatDictation();
      }
    }, 120);
  } catch (err) {
    isRecordingClip = false;
    btn?.classList.remove('rec');
    setChatStatus('error', err.message);
    showNote(err.message, true);
    toast(err.message, 6000);
    if (err?.message) speakImmediate(err.message);
    HUD.log(`[ERR MIC] ${err.message}`, 'err');
  }
}

/* ===== LIVE VOICE CALL OVERLAY (GEMINI 4 LIVE) ===== */
let liveUserCaptionEl = null;
let liveAiCaptionEl = null;

function appendVoiceCaption(who, text, cls = '') {
  const box = $('voiceCaptions');
  if (!box) return null;
  const div = document.createElement('div');
  div.className = 'cap-line ' + cls;
  div.innerHTML = `<span class="cwho">${escapeHtml(who)}</span><span class="ctxt"></span>`;
  div.querySelector('.ctxt').textContent = text;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}

/** Turn raw Live/socket errors into something a user can act on. */
function friendlyLiveError(raw) {
  const msg = String(raw || '');
  if (/MIC_DENIED/i.test(msg)) {
    return 'Microphone permission was denied. Allow Microphone for this app/site (browser or Android app permissions), then tap Live Voice again.';
  }
  if (/NO_MIC/i.test(msg)) {
    return 'No microphone was found on this device.';
  }
  if (/MIC_BUSY/i.test(msg)) {
    return 'The microphone is busy in another app. Close the other app, then try again.';
  }
  if (/INSECURE/i.test(msg)) {
    return 'Microphone needs a secure (HTTPS) page. Open the app over HTTPS or localhost.';
  }
  if (/MIC_ERROR/i.test(msg)) {
    return msg.replace(/^MIC_ERROR:\s*/i, 'Could not start the microphone. ').slice(0, 220);
  }
  if (/api key not valid|api_key_invalid|invalid api key|no gemini api key/i.test(msg)) {
    return 'Invalid or missing Gemini API key. Open Settings → API Key and paste a valid key from aistudio.google.com/apikey.';
  }
  if (/permission|not found|does not have access|not supported/i.test(msg)) {
    return 'This API key cannot use the selected Live model. Choose 3.1 LIVE in Settings → Live Voice Model, or use another key.';
  }
  if (/quota|resource_exhausted|429|limit/i.test(msg)) {
    return 'Live voice free quota is exhausted. Try again later, or choose 3.1 LIVE in Settings.';
  }
  if (/timed out|timeout|network|websocket|connection closed/i.test(msg)) {
    return 'Could not connect to Gemini Live (network). Check your internet and tap Live Voice again.';
  }
  return msg.slice(0, 220);
}

/**
 * Speak a short message immediately with the built-in voice. Used for errors
 * so the user hears the problem without waiting for a Gemini TTS round-trip.
 */
function speakImmediate(text) {
  try {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
    const clean = String(text || '').replace(/\s+/g, ' ').replace(/^\[[^\]]*\]\s*/, '').trim();
    if (!clean) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(clean.slice(0, 320));
    u.lang = /[\u0980-\u09FF]/.test(clean) ? 'bn-BD' : 'en-US';
    u.rate = 1.02;
    u.pitch = 0.82;
    u.volume = 1;
    window.speechSynthesis.speak(u);
  } catch { /* speech is best-effort */ }
}

function showVoiceAlert(msg) {
  speakImmediate(msg);
  const el = $('voiceAlert');
  if (el) {
    el.textContent = msg;
    if (/Settings/i.test(msg)) {
      const b = document.createElement('button');
      b.className = 'pill-btn';
      b.type = 'button';
      b.textContent = 'OPEN SETTINGS';
      b.style.marginTop = '8px';
      b.addEventListener('click', () => openPane('setView'));
      el.appendChild(b);
    }
    if (/MIC_|Microphone|microphone|INSECURE/i.test(msg)) {
      // The alert for a mic problem also offers a way to (re)request the
      // permission, since a previously denied prompt cannot be re-shown.
      const b = document.createElement('button');
      b.className = 'pill-btn';
      b.type = 'button';
      b.textContent = 'GRANT MICROPHONE';
      b.style.marginTop = '8px';
      b.addEventListener('click', () => requestMicPermission());
      el.appendChild(b);
    }
    el.hidden = false;
  }
  toast(msg, 7000);
}

/** Ask for (or re-ask) microphone permission outside of the Live flow. */
async function requestMicPermission() {
  try {
    await AudioEngine.prepareMic();
    toast('Microphone permission granted.');
  } catch (err) {
    const msg = friendlyLiveError(err?.message || String(err));
    showVoiceAlert(msg);
  }
}

function startOrbLoop() {
  cancelAnimationFrame(orbRaf);
  const orb = $('voiceOrb');
  const tick = () => {
    if (!liveSession) return;
    const amp = Math.max(AudioEngine.getMicAmplitude(), AudioEngine.getOutputAmplitude());
    if (orb) {
      orb.style.setProperty('--amp', amp.toFixed(3));
      orb.classList.toggle('speaking', AudioEngine.isPlaying());
    }
    orbRaf = requestAnimationFrame(tick);
  };
  orbRaf = requestAnimationFrame(tick);
}

async function startLiveVoiceCall(silent = false) {
  const s = Store.getSettings();
  if (!s.apiKey) {
    toast('No Gemini API key. Opening Settings…', 5000);
    speakImmediate('No Gemini API key set. Open Settings and paste your key.');
    openPane('setView');
    HUD.log('Add Gemini API key in Settings first.', 'warn');
    return;
  }

  if (liveSession) {
    // Tapping the Live start control while a call is running stops it.
    await stopLiveVoiceCall(true);
    return;
  }

  GeminiTTS.stop();
  if (!silent) openPane('voiceView');
  if ($('voiceCaptions')) $('voiceCaptions').innerHTML = '';
  if ($('voiceAlert')) { $('voiceAlert').hidden = true; $('voiceAlert').textContent = ''; }
  if ($('voiceModelBadge')) $('voiceModelBadge').textContent = s.liveModel.toUpperCase();
  if (!silent && $('voiceStateLbl')) $('voiceStateLbl').textContent = 'REQUESTING MICROPHONE…';

  // Start getUserMedia inside the tap gesture. Otherwise the permission
  // sheet never appears while the WebSocket is connecting and the mic looks
  // "broken" even though permission was never asked.
  const micReady = AudioEngine.prepareMic();
  micReady.catch(() => { /* reported below with a spoken English error */ });
  if ($('btnMuteMic')) $('btnMuteMic').classList.remove('active');
  $('btnMicDock')?.classList.add('live');

  liveUserCaptionEl = null;
  liveAiCaptionEl = null;
  let liveErrorShown = false;
  let userTurnText = '';
  let aiTurnText = '';

  liveSession = new GeminiLiveSession({
    onState: (st) => {
      // Keep the failure label on screen while the error alert is visible.
      if (st === 'idle' && $('voiceAlert') && !$('voiceAlert').hidden) return;
      const labels = {
        connecting: 'ESTABLISHING NEURAL LINK…',
        listening: 'LISTENING · SPEAK NATURALLY',
        thinking: 'PROCESSING…',
        speaking: 'JARVIS SPEAKING… (TAP ■ TO STOP)',
        idle: 'SESSION ENDED',
      };
      if ($('voiceStateLbl')) $('voiceStateLbl').textContent = labels[st] || st.toUpperCase();
      if ($('hudVoiceStat')) $('hudVoiceStat').textContent = st === 'idle' ? 'Ready' : 'Live: ' + st;
    },
    onUserInterim: (txt) => {
      if (!liveUserCaptionEl) liveUserCaptionEl = appendVoiceCaption('YOU (LIVE)', txt, 'user');
      else liveUserCaptionEl.querySelector('.ctxt').textContent = txt;
      $('voiceCaptions').scrollTop = $('voiceCaptions').scrollHeight;
    },
    onUserTranscript: (txt) => {
      userTurnText += (userTurnText ? ' ' : '') + txt.trim();
      if (!liveUserCaptionEl) liveUserCaptionEl = appendVoiceCaption('YOU', userTurnText, 'user');
      else {
        liveUserCaptionEl.querySelector('.cwho').textContent = 'YOU';
        liveUserCaptionEl.querySelector('.ctxt').textContent = userTurnText;
      }
      $('voiceCaptions').scrollTop = $('voiceCaptions').scrollHeight;
    },
    onAiTranscript: (txt) => {
      aiTurnText += txt;
      if (!liveAiCaptionEl) liveAiCaptionEl = appendVoiceCaption('JARVIS', aiTurnText, 'ai');
      else liveAiCaptionEl.querySelector('.ctxt').textContent = aiTurnText;
      $('voiceCaptions').scrollTop = $('voiceCaptions').scrollHeight;
    },
    onTurnComplete: () => {
      if (userTurnText.trim()) Store.addMessage({ role: 'user', text: userTurnText.trim() });
      if (aiTurnText.trim()) Store.addMessage({ role: 'assistant', text: aiTurnText.trim() });
      renderChatMessages();
      userTurnText = '';
      aiTurnText = '';
      liveUserCaptionEl = null;
      liveAiCaptionEl = null;
    },
    onInterrupted: () => {
      if (aiTurnText.trim()) Store.addMessage({ role: 'assistant', text: aiTurnText.trim() + ' [interrupted]' });
      aiTurnText = '';
      liveAiCaptionEl = null;
      HUD.log('[RUN] LIVE BARGE-IN INTERRUPT', 'dim');
    },
    onToolEvent: (ev) => {
      if (ev.phase === 'start') {
        appendVoiceCaption('AGENT TOOL', `Running ${ev.name}…`, 'tool');
      }
    },
    onLog: (line, lvl) => HUD.log(line, lvl),
    onTimerDone: handleTimerDone,
    onMicActive: (active) => {
      if (!active) return;
      if ($('voiceStateLbl')) $('voiceStateLbl').textContent = 'MIC ON · LISTENING';
      if ($('voiceAlert')) $('voiceAlert').hidden = true;
    },
    onError: (errMsg) => {
      const nice = friendlyLiveError(errMsg);
      liveErrorShown = true;
      appendVoiceCaption('ERROR', nice, 'tool');
      if ($('voiceStateLbl')) $('voiceStateLbl').textContent = 'DISCONNECTED';
      showVoiceAlert(nice);
      HUD.log('[ERR LIVE] ' + nice, 'err');
      $('btnMicDock')?.classList.remove('live');
      liveSession = null;
    }
  });

  try {
    await micReady;
    if ($('voiceStateLbl')) $('voiceStateLbl').textContent = 'CONNECTING TO GEMINI LIVE…';
    await liveSession.start();
    const used = liveSession.model || s.liveModel;
    if ($('voiceModelBadge')) $('voiceModelBadge').textContent = used.toUpperCase();
    AudioEngine.playChime(880, 0.08, s.uiSound);
    HUD.log('[RUN] LIVE VOICE ACTIVE (' + used.toUpperCase() + ')', 'ok');
    if ($('voiceStateLbl')) $('voiceStateLbl').textContent = 'MIC ON · SPEAK NOW';
    startOrbLoop();
  } catch (err) {
    const msg = friendlyLiveError(err?.message || String(err));
    if (!liveErrorShown) appendVoiceCaption('CONNECTION ERROR', msg, 'tool');
    if ($('voiceStateLbl')) $('voiceStateLbl').textContent = 'CONNECTION FAILED';
    AudioEngine.cancelPreparedMic();
    showVoiceAlert(msg);
    HUD.log('[ERR LIVE] ' + msg, 'err');
    await stopLiveVoiceCall(false);
  }
}

async function stopLiveVoiceCall(closeOverlay = true) {
  cancelAnimationFrame(orbRaf);
  if (liveSession) {
    const s = liveSession;
    liveSession = null;
    await s.stop();
  }
  $('btnMicDock')?.classList.remove('live');
  if ($('hudVoiceStat')) $('hudVoiceStat').textContent = Store.getSettings().apiKey ? 'Ready' : 'No Key';
  if ($('voiceStateLbl') && $('voiceAlert')?.hidden) $('voiceStateLbl').textContent = 'CALL ENDED';
  if ($('btnMuteMic')) $('btnMuteMic').classList.remove('active');
  AudioEngine.setMicMuted(false);
  if (closeOverlay) closePane('voiceView');
}

/* ===== WORKSPACE DRAWER (SESSIONS / TASKS / MEMORY) ===== */
function updateTasksBadge() {
  const openCount = Store.getTasks().filter(t => !t.done).length;
  const badge = $('tasksBadge');
  if (badge) {
    badge.hidden = openCount === 0;
    badge.textContent = String(openCount);
  }
}

function renderDrawer() {
  const body = $('drawerBody');
  if (!body) return;

  document.querySelectorAll('#drawerTabs button').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === activeDrawerTab);
  });

  if (activeDrawerTab === 'sessions') {
    const sessions = Store.getSessions();
    const activeId = Store.getActiveSession().id;
    body.innerHTML = `<button type="button" class="pill-btn primary" id="btnNewSession">+ NEW MISSION CHAT</button>` +
      sessions.map(s => `
        <div class="dcard${s.id === activeId ? ' active' : ''}">
          <div class="dcard-main" data-open-session="${s.id}">
            <b>${escapeHtml(s.title || 'New Mission')}</b>
            <small>${(s.messages || []).length} messages · ${formatTime(s.updatedAt)}</small>
          </div>
          ${sessions.length > 1 ? `<button type="button" class="pill-btn" data-del-session="${s.id}">DEL</button>` : ''}
        </div>
      `).join('');
  } else if (activeDrawerTab === 'tasks') {
    const tasks = Store.getTasks();
    body.innerHTML = `
      <div class="add-row">
        <input id="newTaskInput" type="text" placeholder="Add agent task…">
        <button type="button" class="pill-btn primary" id="btnAddTask">ADD</button>
      </div>
      ${tasks.length ? tasks.map(t => `
        <div class="dcard">
          <div class="dcard-main" data-toggle-task="${t.id}">
            <b style="${t.done ? 'text-decoration:line-through;opacity:.55' : ''}">${t.done ? '✓ ' : '○ '}${escapeHtml(t.title)}</b>
            <small>Priority: ${t.priority.toUpperCase()} · ${t.done ? 'COMPLETED' : 'OPEN'}</small>
          </div>
          <button type="button" class="pill-btn" data-del-task="${t.id}">DEL</button>
        </div>
      `).join('') : '<div class="dcard"><div class="dcard-main"><b>No tasks yet</b><small>Ask JARVIS to plan tasks or add one above.</small></div></div>'}
    `;
  } else {
    const mems = Store.getMemories();
    body.innerHTML = `
      <div class="add-row">
        <input id="newMemKey" type="text" placeholder="Key (e.g. name)" style="max-width:38%">
        <input id="newMemVal" type="text" placeholder="Value to remember">
        <button type="button" class="pill-btn primary" id="btnAddMem">SAVE</button>
      </div>
      ${mems.length ? mems.map(m => `
        <div class="dcard">
          <div class="dcard-main">
            <b>${escapeHtml(m.key)}</b>
            <small>${escapeHtml(m.value)}</small>
          </div>
          <button type="button" class="pill-btn" data-del-mem="${escapeHtml(m.id)}">DEL</button>
        </div>
      `).join('') : '<div class="dcard"><div class="dcard-main"><b>Memory bank empty</b><small>Say "Remember my name is…" or add manually.</small></div></div>'}
    `;
  }
}

/* ===== SETTINGS RENDER & EVENTS ===== */
let apiKeyDraft = null;

function paintApiStatus() {
  const stat = $('apiTestStat');
  const key = Store.getSettings().apiKey;
  if (stat) {
    stat.textContent = apiTestBanner.msg || (key ? 'Ready · tap TEST to verify' : 'Not configured');
    stat.className = 'aistat' + (apiTestBanner.cls ? ' ' + apiTestBanner.cls : '');
  }
  const hint = $('apiKeyHint');
  if (hint) {
    hint.textContent = key
      ? 'Saved locally · last 4 chars ••••' + key.slice(-4)
      : 'Free key from aistudio.google.com/apikey';
  }
}

// Read the clipboard through every API the app may run under: Capacitor on
// Android, the async Clipboard API on HTTPS, and the legacy paste command.
async function readClipboardText() {
  // 1) Capacitor native clipboard (APK build)
  try {
    const plugin = window.Capacitor?.Plugins?.Clipboard;
    if (plugin && typeof plugin.read === 'function') {
      const res = await plugin.read();
      if (res?.value) return res.value;
    }
  } catch { /* try next */ }

  // 2) Async Clipboard API (needs HTTPS + permission)
  try {
    if (navigator.clipboard && navigator.clipboard.readText) {
      const text = await Promise.race([
        navigator.clipboard.readText(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1200)),
      ]);
      if (text) return text;
    }
  } catch { /* try next */ }

  // 3) Legacy execCommand('paste') into a temporary focused textarea
  try {
    const ta = document.createElement('textarea');
    ta.value = '';
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let pasted = '';
    const onPaste = (e) => {
      pasted = e.clipboardData?.getData('text') || '';
      e.preventDefault();
    };
    ta.addEventListener('paste', onPaste);
    let ok = false;
    try { ok = document.execCommand('paste'); } catch { ok = false; }
    ta.removeEventListener('paste', onPaste);
    const value = pasted || ta.value;
    document.body.removeChild(ta);
    if (ok && value) return value;
  } catch { /* fall through */ }

  return '';
}

function fillApiKey(raw) {
  const key = cleanApiKey(raw || '');
  const inp = $('setApiKey');
  if (!key) return false;
  if (inp) inp.value = key;
  apiKeyDraft = key;
  return true;
}

// Guaranteed path: a plain textarea where the normal long-press → Paste works
// even when the app is not allowed to read the clipboard itself.
function openKeyPasteSheet(prefill = '') {
  let sheet = $('keyPasteSheet');
  if (sheet) sheet.remove();
  sheet = document.createElement('div');
  sheet.id = 'keyPasteSheet';
  sheet.className = 'paste-sheet';
  sheet.innerHTML = `
    <div class="paste-card" role="dialog" aria-modal="true" aria-label="Paste API key">
      <b>Paste your Gemini API key</b>
      <small>Long-press the box below and choose <b>Paste</b>.</small>
      <textarea id="keyPasteArea" rows="3" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="AIza..."></textarea>
      <div class="paste-actions">
        <button class="pill-btn" id="keyPasteCancel" type="button">CANCEL</button>
        <button class="pill-btn primary" id="keyPasteUse" type="button">USE KEY</button>
      </div>
    </div>`;
  document.body.appendChild(sheet);
  const area = $('keyPasteArea');
  if (area) {
    area.value = prefill || '';
    setTimeout(() => { try { area.focus(); } catch {} }, 60);
  }
  const close = () => { try { sheet.remove(); } catch {} };
  $('keyPasteCancel')?.addEventListener('click', close);
  sheet.addEventListener('click', (e) => { if (e.target === sheet) close(); });
  $('keyPasteUse')?.addEventListener('click', () => {
    const raw = area?.value || '';
    if (fillApiKey(raw)) {
      close();
      toast('Key pasted — tap SAVE.', 5000);
    } else {
      toast('That does not look like an API key. Copy it again.', 6500);
    }
  });
}

async function pasteApiKey() {
  const text = await readClipboardText();
  if (fillApiKey(text)) {
    toast('Key pasted from clipboard — tap SAVE.', 5000);
    return;
  }
  // Could not read the clipboard: open a plain paste box (always works).
  openKeyPasteSheet(text || '');
  toast('Clipboard blocked — long-press in the box and choose Paste.', 7000);
}

let _apiTestInFlight = false;
let _apiTestedKey = '';

async function runApiTest(silent = false) {
  const key = Store.getSettings().apiKey;
  if (!key) {
    _apiTestedKey = '';
    apiTestBanner = { msg: 'Set the API key first, then SAVE.', cls: 'bad' };
    paintApiStatus();
    return;
  }
  if (_apiTestInFlight && silent) return;
  _apiTestInFlight = true;
  _apiTestedKey = key;
  apiTestBanner = { msg: 'Checking Gemini API…', cls: '' };
  paintApiStatus();
  const t0 = performance.now();
  try {
    const res = await testGeminiConnection();
    const ms = Math.round(performance.now() - t0);
    apiTestBanner = { msg: `Connected ✓ ${res.model} · ${res.engine} · ${ms}ms`, cls: 'ok' };
    HUD.log(`[SYS] API CONNECTED (${res.model} · ${res.engine} · ${ms}ms)`, 'ok');
    if (!silent) toast(`API connected · ${res.model}`, 4000);
  } catch (err) {
    const errMsg = friendlyApiError(err);
    apiTestBanner = { msg: errMsg, cls: 'bad' };
    HUD.log(`[ERR ${err?.status || 'API'}] ${errMsg}`, 'err');
    if (!silent) toast(errMsg, 6500);
  } finally {
    _apiTestInFlight = false;
  }
  paintApiStatus();
}

function renderSettings() {
  const s = Store.getSettings();
  const profiles = Array.isArray(s.voiceProfiles) ? s.voiceProfiles : [];
  const body = $('settingsBody');
  if (!body) return;

  const liveVal = $('setApiKey');
  if (liveVal) apiKeyDraft = liveVal.value;

  const coreBtns = CORE_MODELS.map(m =>
    `<button type="button" data-core="${m.id}" aria-pressed="${s.coreModel === m.id}">${m.label}</button>`
  ).join('');

  const liveBtns = LIVE_MODELS.map(m =>
    `<button type="button" data-live="${m.id}" aria-pressed="${s.liveModel === m.id}">${m.label}</button>`
  ).join('');

  const ttsModelBtns = TTS_MODELS.map(m =>
    `<button type="button" data-tts="${m.id}" aria-pressed="${s.ttsModel === m.id}">${m.label}</button>`
  ).join('');

  const STT_MODELS_UI = [
    { id: 'gemini-3.5-transcribe', label: 'ACCURATE', hint: 'Best speech accuracy · recommended' },
    { id: 'gemini-3.5-flash-lite', label: 'FAST', hint: 'Faster, lighter · may miss a word' },
  ];
  const sttBtns = STT_MODELS_UI.map(m =>
    `<button type="button" data-stt="${m.id}" aria-pressed="${s.sttModel === m.id}">${m.label}</button>`
  ).join('');
  const sttDesc = (STT_MODELS_UI.find(m => m.id === s.sttModel) || STT_MODELS_UI[0]).hint;

  const langBtns = [
    ['bn', 'Bangla'], ['en', 'English'], ['auto', 'Auto']
  ].map(([k, lbl]) =>
    `<button type="button" data-lang="${k}" aria-pressed="${s.lang === k}">${lbl}</button>`
  ).join('');

  const selectedVoice = (s.voicePersona === 'myraa') ? 'MYRAA'
    : (s.voicePersona === 'arlo' ? 'ARLO' : (s.voicePersona === 'finn' ? 'FINN' : 'JARVIS'));

  const coreDesc = (CORE_MODELS.find(m => m.id === s.coreModel) || {}).desc || '';

  const cu = (Auth.currentUser && Auth.currentUser()) || null;
  let accountLabel = 'Not signed in';
  if (cu && cu.email) {
    const pm = /^p(\d+)@jarvis-user\.local$/.exec(cu.email);
    accountLabel = pm ? 'Mobile ' + pm[1] : cu.email;
  }

  body.innerHTML = `
    <section class="sg">
      <h3>ACCOUNT</h3>
      <div class="box">
        <div class="sr">
          <div>
            <b>Signed in</b>
            <small>${escapeHtml(accountLabel)}</small>
          </div>
          <div class="rowbtns">
            <button class="rst" id="btnSignOut" type="button">SIGN OUT</button>
          </div>
        </div>
        <div class="sr">
          <div><small>Chats and settings are saved to this account in the cloud.</small></div>
        </div>
      </div>
    </section>

    <section class="sg">
      <h3>GEMINI API</h3>
      <div class="box api-box">
        <div class="sr">
          <div>
            <b>API Key</b>
            <small id="apiKeyHint">${s.apiKey ? 'Saved locally · last 4 chars ••••' + escapeHtml(s.apiKey.slice(-4)) : 'Free key from aistudio.google.com/apikey'}</small>
          </div>
        </div>
        <div class="keyrow">
          <input class="aiin" id="setApiKey" type="password" inputmode="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Paste Gemini API key" value="${escapeHtml(apiKeyDraft === null ? '' : apiKeyDraft)}">
          <button class="pill-btn keyeye" id="btnShowKey" type="button" aria-pressed="false">SHOW</button>
        </div>
        <div class="keyrow keybtns">
          <button class="pill-btn" id="btnPasteKey" type="button">PASTE</button>
          <button class="pill-btn primary" id="btnSaveKey" type="button">SAVE</button>
          <a class="pill-btn getkey" id="btnGetKey" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">GET FREE KEY ↗</a>
        </div>
        <div class="sr">
          <div><b>Connection</b><small class="aistat ${apiTestBanner.cls}" id="apiTestStat">${escapeHtml(apiTestBanner.msg || (s.apiKey ? 'Ready · tap TEST to verify' : 'Not configured'))}</small></div>
          <div class="rowbtns">
            <button class="pill-btn primary" id="btnTestKey" type="button">TEST</button>
            ${s.apiKey ? '<button class="rst" id="btnRemoveKey" type="button">REMOVE</button>' : ''}
          </div>
        </div>
        <div class="api-tip">
          Free tier quota: <b>3.5 LITE</b> gives ~500 requests/day. 4.x and Pro models usually hit 429 (limit reached) on the free tier.
          <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Where to get an API key? →</a>
        </div>
      </div>
    </section>

    <section class="sg">
      <h3>CORE ENGINE & MODELS</h3>
      <div class="box">
        <div class="sr wrap">
          <div><b>Chat & Agent Model</b><small>${escapeHtml(s.coreModel)} · ${escapeHtml(coreDesc)}</small></div>
          <div class="seg">${coreBtns}</div>
        </div>
        <div class="sr wrap">
          <div><b>Live Voice Model (Realtime)</b><small>${escapeHtml(s.liveModel)} · Native PCM audio</small></div>
          <div class="seg">${liveBtns}</div>
        </div>
        <div class="sr wrap">
          <div><b>Chat Voice Engine</b><small>${escapeHtml(s.ttsModel)}</small></div>
          <div class="seg">${ttsModelBtns}</div>
        </div>
        <div class="sr wrap">
          <div><b>Voice</b><small>Same voice for chat replies and realtime calls</small></div>
          <div class="seg voice-seg">
            <button type="button" data-voice="JARVIS" aria-pressed="${selectedVoice === 'JARVIS'}">JARVIS (Male)</button>
            <button type="button" data-voice="MYRAA" aria-pressed="${selectedVoice === 'MYRAA'}">MYRAA (Female)</button>
            <button type="button" data-voice="ARLO" aria-pressed="${selectedVoice === 'ARLO'}">ARLO (Calm)</button>
            <button type="button" data-voice="FINN" aria-pressed="${selectedVoice === 'FINN'}">FINN (Bright)</button>
          </div>
        </div>
        <div class="sr wrap">
          <div><b>Speech Recognition</b><small>${escapeHtml(sttDesc)}</small></div>
          <div class="seg stt-seg">${sttBtns}</div>
        </div>
      </div>
    </section>

    <section class="sg">
      <h3>VOICE & BEHAVIOR</h3>
      <div class="box">
        <div class="sr wrap">
          <div><b>Default Language</b><small>Auto-adapts when speaking or typing</small></div>
          <div class="seg">${langBtns}</div>
        </div>
        <div class="sr wrap">
          <div><b>User Name / Title</b><small>JARVIS will call you by this name (examples: Sir, Boss, Shagor). Leave empty for no title.</small></div>
          <div class="rowbtns" style="width:100%;max-width:420px;">
            <input class="aiin" id="setUserTitle" type="text" maxlength="24" autocomplete="off" spellcheck="false" placeholder="Sir / Boss / Shagor" value="${escapeHtml(s.userTitle || '')}" style="min-width:0;flex:1;">
            <button class="pill-btn" id="btnSaveUserTitle" type="button">SAVE</button>
          </div>
        </div>
        <div class="sr">
          <div><b>Auto-Speak Chat Replies</b><small>Same voice as realtime · falls back automatically</small></div>
          <button class="tg" role="switch" data-tg="autoSpeak" aria-checked="${!!s.autoSpeak}"></button>
        </div>
        <div class="sr">
          <div><b>Google Search Grounding</b><small>Allow real-time web knowledge lookup</small></div>
          <button class="tg" role="switch" data-tg="googleSearch" aria-checked="${!!s.googleSearch}"></button>
        </div>
      </div>
    </section>

    <section class="sg">
      <h3>OWNER VOICE ID</h3>
      <div class="box">
        <div class="sr">
          <div><b>Owner Voice Lock</b><small>${profiles.length ? profiles.length + ' voice(s) enrolled' : 'Enrol your voice below first'}</small></div>
          <button class="tg" role="switch" data-tg="ownerLock" aria-checked="${!!s.ownerLock}"></button>
        </div>
        <div class="sr">
          <div><b>Outside Mode</b><small>Answer only the owner (rank 0), ignore family and strangers</small></div>
          <button class="tg" role="switch" data-tg="ownerOutside" aria-checked="${!!s.ownerOutside}"></button>
        </div>
        <div class="sr wrap">
          <div><b>Voice profiles</b><small>Owner + approved family, with rank</small></div>
          <div class="rowbtns">
            <button class="pill-btn primary" type="button" data-act="enrollOwner">ENROL OWNER</button>
            <button class="pill-btn" type="button" data-act="enrollFamily">ADD FAMILY</button>
            ${profiles.length ? '<button class="rst" type="button" data-act="clearVoices">CLEAR</button>' : ''}
          </div>
        </div>
        ${profiles.length ? `<div class="sr"><div><b>Known voices</b><small>${profiles.map(p => escapeHtml(p.name) + ' · rank ' + p.rank).join('<br>')}</small></div></div>` : ''}
        <div class="sr"><div><b>How it works</b><small>On-device fingerprint (spectrum, MFCC, pitch). No face data and no cloud upload. It filters background/unknown voices; it is not bank-grade identification.</small></div></div>
      </div>
    </section>

    <section class="sg">
      <h3>SECURITY & HUD</h3>
      <div class="box">
        <div class="sr">
          <div><b>Clock Passcode Lock</b><small>Passcode = current clock time (e.g. 1223)</small></div>
          <button class="tg" role="switch" data-tg="lockEnabled" aria-checked="${!!s.lockEnabled}"></button>
        </div>
        <div class="sr">
          <div><b>Startup Boot Intro</b><small>Show Arc Reactor boot sequence</small></div>
          <button class="tg" role="switch" data-tg="introEnabled" aria-checked="${!!s.introEnabled}"></button>
        </div>
        <div class="sr">
          <div><b>HUD Audio Chimes</b><small>Subtle feedback tones</small></div>
          <button class="tg" role="switch" data-tg="uiSound" aria-checked="${!!s.uiSound}"></button>
        </div>
        <div class="sr">
          <div><b>Reset Settings</b><small>Restore defaults (keeps API key)</small></div>
          <button class="rst" id="btnResetSettings" type="button">RESET</button>
        </div>
      </div>
    </section>
  `;
}


let micKeepListening = false;

async function startBackgroundLive() {
  const s = Store.getSettings();
  if (!s.apiKey) {
    openPane('setView');
    toast('Add a Gemini API key in Settings first.');
    speakImmediate('No Gemini API key set. Open Settings and paste your key.');
    return;
  }
  if (liveSession) {
    await stopLiveVoiceCall(false);
    $('btnMicDock')?.classList.remove('live');
    if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
    HUD.log('[MIC] OFF', 'warn');
    return;
  }

  GeminiTTS.stop();
  if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Connecting…';
  $('btnMicDock')?.classList.add('live');

  // Request mic permission in the user gesture.
  const micReady = AudioEngine.prepareMic();
  micReady.catch(() => {});

  let userTurnText = '';
  let aiTurnText = '';

  liveSession = new GeminiLiveSession({
    onState: (st) => {
      const labels = { connecting: 'Connecting…', listening: 'Listening…', thinking: 'Thinking…', speaking: 'Speaking…', idle: 'Mic off' };
      if ($('hudVoiceStat')) $('hudVoiceStat').textContent = labels[st] || st;
    },
    onUserTranscript: (txt) => { userTurnText += (userTurnText ? ' ' : '') + txt.trim(); },
    onAiTranscript: (txt) => { aiTurnText += txt; },
    onTurnComplete: () => {
      if (userTurnText.trim()) Store.addMessage({ role: 'user', text: userTurnText.trim() });
      if (aiTurnText.trim()) Store.addMessage({ role: 'assistant', text: aiTurnText.trim() });
      renderChatMessages();
      userTurnText = '';
      aiTurnText = '';
    },
    onInterrupted: () => {
      if (aiTurnText.trim()) Store.addMessage({ role: 'assistant', text: aiTurnText.trim() + ' [interrupted]' });
      aiTurnText = '';
      HUD.log('[LIVE] INTERRUPTED', 'dim');
    },
    onToolEvent: (ev) => { if (ev.phase === 'start') HUD.log('[TOOL] ' + ev.name, 'dim'); },
    onLog: (line, lvl) => HUD.log(line, lvl),
    onTimerDone: handleTimerDone,
    onMicActive: () => { if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Listening…'; },
    onError: (errMsg) => {
      const nice = friendlyLiveError(errMsg);
      toast(nice, 7000);
      speakImmediate(nice);
      HUD.log('[ERR LIVE] ' + nice, 'err');
      $('btnMicDock')?.classList.remove('live');
      if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
      liveSession = null;
    }
  });

  try {
    await micReady;
    await liveSession.start();
    if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Listening…';
    HUD.log('[LIVE] BACKGROUND VOICE ACTIVE', 'ok');
  } catch (err) {
    const msg = friendlyLiveError(err?.message || String(err));
    toast(msg, 7000);
    speakImmediate(msg);
    HUD.log('[ERR LIVE] ' + msg, 'err');
    AudioEngine.cancelPreparedMic();
    await stopLiveVoiceCall(false);
    $('btnMicDock')?.classList.remove('live');
    if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
  }
}

async function toggleHomeMic() {
  // Use real Live API (same model for voice + text) — like Gemini app.
  if (liveSession) {
    await stopLiveVoiceCall(false);
    $('btnMicDock')?.classList.remove('live');
    if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
    HUD.log('[MIC] OFF', 'warn');
    toast('Mic off.');
    return;
  }
  // Stop any old STT loop if running
  micKeepListening = false;
  stopDictationWatch();
  isRecordingClip = false;
  if (wavRecorder) { try { await wavRecorder.stop(); } catch {} wavRecorder = null; }
  await startBackgroundLive();
}

async function startHomeListeningCycle() {
  if (!micKeepListening) return;
  const ttsSpeaking = (typeof window !== 'undefined' && window.speechSynthesis && window.speechSynthesis.speaking);
  if (isChatBusy || AudioEngine.isPlaying() || ttsSpeaking) {
    setTimeout(() => { if (micKeepListening) startHomeListeningCycle(); }, 400);
    return;
  }
  try {
    AudioEngine.unlock();
    await AudioEngine.prepareMic();
    wavRecorder = await AudioEngine.startWavRecorder();
    isRecordingClip = true;
    dictationStartedAt = Date.now();
    $('btnMicDock')?.classList.add('live');
    if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Listening…';
    HUD.log('[MIC] LISTENING (speak now)', 'dim');

    let loudAt = Date.now();
    let heard = false;
    stopDictationWatch();
    dictationWatch = setInterval(() => {
      if (!isRecordingClip) { stopDictationWatch(); return; }
      const amp = AudioEngine.getMicAmplitude();
      if (amp > 0.05) { loudAt = Date.now(); heard = true; }
      const silentFor = Date.now() - loudAt;
      const total = Date.now() - dictationStartedAt;
      // Faster stop: 0.7s silence after speech.
      if ((heard && silentFor > 700 && total > 600) || (!heard && total > 8000) || total > 20000) {
        finishHomeDictation();
      }
    }, 120);
  } catch (err) {
    isRecordingClip = false;
    wavRecorder = null;
    $('btnMicDock')?.classList.remove('live');
    micKeepListening = false;
    const msg = friendlyLiveError(err?.message || String(err));
    showNote(msg, true);
    toast(msg, 7000);
    if (msg) speakImmediate(msg);
    HUD.log('[ERR MIC] ' + msg, 'err');
  }
}

async function finishHomeDictation() {
  stopDictationWatch();
  if (!isRecordingClip) return;
  isRecordingClip = false;
  if (!wavRecorder) return;
  if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Processing…';
  HUD.log('[RUN] STT ENGINE PROCESSING', 'dim');
  try {
    const clip = await wavRecorder.stop();
    wavRecorder = null;
    if (clip.durationSec < 0.35) {
      // No real speech - keep listening if mic is still on.
      if (micKeepListening) {
        if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Listening…';
        setTimeout(() => { if (micKeepListening) startHomeListeningCycle(); }, 300);
      } else {
        if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
      }
      return;
    }
    const transcript = await transcribeWithGemini(clip.base64, clip.mimeType);
    if (transcript && transcript.trim()) {
      const gate = ownerVoiceGate(clip);
      if (!gate.ok) {
        reportIgnoredVoice(gate);
        if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Listening…';
        return;
      }
      if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Heard';
      await submitChatText(transcript.trim());
    } else {
      HUD.log('[STT] EMPTY TRANSCRIPT', 'warn');
    }
  } catch (err) {
    wavRecorder = null;
    const msg = friendlyApiError(err);
    showNote(msg, true);
    toast(msg, 5000);
    HUD.log('[ERR STT] ' + msg, 'err');
  } finally {
    // Keep listening continuously until user turns mic off.
    // Wait for TTS playback to finish to avoid echo.
    if (micKeepListening) {
      const waitAndListen = () => {
        if (!micKeepListening) { $('btnMicDock')?.classList.remove('live'); if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off'; return; }
        const ttsSpeaking = (typeof window !== 'undefined' && window.speechSynthesis && window.speechSynthesis.speaking);
        if (isChatBusy || AudioEngine.isPlaying() || ttsSpeaking) { setTimeout(waitAndListen, 300); return; }
        if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Listening…';
        startHomeListeningCycle();
      };
      setTimeout(waitAndListen, 500);
    } else {
      $('btnMicDock')?.classList.remove('live');
      if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
    }
  }
}
/* ===== WIRE ALL EVENTS ===== */
let authMode = 'login'; // login | signup
let authMethod = 'gmail'; // gmail | phone

function setAuthMsg(msg, ok=false) {
  const el = $('authMsg');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'auth-msg' + (ok ? ' ok' : '') + (msg ? ' show' : '');
}

function setAuthBusy(busy, label) {
  const b = $('btnAuthSubmit');
  if (!b) return;
  b.classList.toggle('busy', !!busy);
  b.disabled = !!busy;
  const t = b.querySelector('.auth-main-txt');
  if (t) t.textContent = label || (authMode === 'login' ? 'LOG IN' : 'CREATE ACCOUNT');
}

const authDraftId = { gmail: '', phone: '' };

function updateAuthUI() {
  const isPhone = authMethod === 'phone';
  const signup = authMode === 'signup';
  const idEl = $('authId');
  if ($('authIdLabel')) $('authIdLabel').textContent = isPhone ? 'Mobile number' : 'Gmail address';
  if (idEl) {
    idEl.type = isPhone ? 'tel' : 'email';
    idEl.inputMode = isPhone ? 'tel' : 'email';
    idEl.placeholder = isPhone ? '01XXXXXXXXX' : 'you@gmail.com';
    idEl.autocomplete = isPhone ? 'tel' : 'username';
  }
  const passEl = $('authPass');
  if (passEl) passEl.autocomplete = signup ? 'new-password' : 'current-password';
  if ($('authPass2Field')) $('authPass2Field').hidden = !signup;
  if ($('authTitle')) $('authTitle').textContent = signup ? 'Create your account' : 'Welcome back';
  if ($('authSub')) $('authSub').textContent = signup
    ? 'Set up your private cloud workspace.'
    : 'Log in to continue to your agent.';
  if ($('authSwitchTxt')) $('authSwitchTxt').textContent = signup ? 'Already have an account?' : 'New to Jarvis?';
  const toggle = $('btnAuthToggle');
  if (toggle) toggle.textContent = signup ? 'Log in' : 'Create an account';
  setAuthBusy(false, signup ? 'CREATE ACCOUNT' : 'LOG IN');
  document.querySelectorAll('[data-auth-tab]').forEach(b => b.classList.toggle('active', b.dataset.authTab === authMethod));
  setAuthMsg('');
}

function authErrorText(e, method = authMethod, knownAccount = false) {
  const isPhone = method === 'phone';
  const raw = String((e && (e.message || e.code)) || e || '');
  const m = raw.match(/\(auth\/([^)]+)\)/);
  const code = (e && e.code) || (m ? 'auth/' + m[1] : '');
  const map = {
    'auth/invalid-credential': knownAccount
      ? 'Wrong password. Please check your password and try again.'
      : (isPhone
          ? 'Wrong mobile number or password. Check your number and password and try again.'
          : 'Wrong Gmail address or password. Check your Gmail and password and try again.'),
    'auth/invalid-login-credentials': knownAccount
      ? 'Wrong password. Please check your password and try again.'
      : (isPhone
          ? 'Wrong mobile number or password. Check your number and password and try again.'
          : 'Wrong Gmail address or password. Check your Gmail and password and try again.'),
    'auth/wrong-password': 'Wrong password. Please check your password and try again.',
    'auth/user-not-found': isPhone
      ? 'No account found with this mobile number. Check the number or create an account.'
      : 'No account found with this Gmail address. Check it or create an account.',
    'auth/invalid-email': isPhone
      ? 'Invalid mobile number. Enter a valid 10–15 digit number.'
      : 'That Gmail address is not valid. Check it and try again.',
    'auth/email-already-in-use': isPhone
      ? 'This mobile number already has an account. Log in instead.'
      : 'This Gmail address already has an account. Log in instead.',
    'auth/weak-password': 'Password is too weak — use at least 6 characters.',
    'auth/network-request-failed': 'Network error. Check your internet connection and try again.',
    'auth/too-many-requests': 'Too many attempts. Wait a minute, then try again.',
    'auth/operation-not-allowed': 'This sign-in method is disabled in Firebase Console → Authentication → Sign-in method.',
    'auth/invalid-api-key': 'Firebase API key is invalid. Check js/firebase-config.js.',
    'auth/unauthorized-domain': 'This domain is not authorized in Firebase Authentication settings.',
    'auth/app-not-authorized': 'This domain or app signature is not authorized in Firebase Authentication settings.',
    'auth/invalid-phone-number': 'Invalid mobile number. Include country code (e.g. 01XXXXXXXXX or +8801XXXXXXXXX).',
    'auth/invalid-verification-code': 'Wrong OTP code. Check the 6-digit SMS code and try again.',
    'auth/code-expired': 'OTP code expired. Tap RESEND OTP to get a new code.',
    'auth/captcha-check-failed': 'reCAPTCHA check failed. Authorize localhost/domain in Firebase Authentication → Settings.',
    'auth/missing-client-identifier': 'Phone verification not configured in Firebase Console (check Authorized domains / SHA-1).',
    'auth/quota-exceeded': 'Firebase SMS OTP quota exceeded. Try again later or use Gmail.',
    'auth/billing-not-enabled': 'Real SMS OTP needs Firebase Blaze plan, or add a Phone test number in Firebase Console.',
    'auth/internal-error': 'Login service error. Try again in a moment.',
    'auth/missing-password': 'Enter your password.'
  };
  if (map[code]) return map[code];
  const cleaned = raw.replace('Firebase: ', '').replace(/\(auth\/.*\)\.?/g, '').trim();
  return cleaned || 'Could not log in. Please try again.';
}

async function knownIdKey(method, identifier) {
  const norm = Auth.normalizedId ? Auth.normalizedId(method, identifier) : String(identifier || '').trim().toLowerCase();
  const text = `${method}:${norm}`;
  try {
    const dig = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(dig)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
  } catch {
    return text;
  }
}

async function isKnownIdentifier(method, identifier) {
  try {
    const k = await knownIdKey(method, identifier);
    const list = JSON.parse(localStorage.getItem('jarvis_known_ids') || '[]');
    return Array.isArray(list) && list.includes(k);
  } catch { return false; }
}

async function rememberIdentifier(method, identifier) {
  try {
    const k = await knownIdKey(method, identifier);
    const list = JSON.parse(localStorage.getItem('jarvis_known_ids') || '[]');
    const next = [k, ...(Array.isArray(list) ? list.filter(x => x !== k) : [])].slice(0, 20);
    localStorage.setItem('jarvis_known_ids', JSON.stringify(next));
  } catch {}
}

function validateAuthInput(identifier, password) {
  if (!identifier) return authMethod === 'phone' ? 'Enter your mobile number.' : 'Enter your Gmail address.';
  if (authMethod === 'gmail') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(identifier)) {
      return 'Wrong Gmail address format (example: you@gmail.com).';
    }
    const dom = identifier.split('@')[1]?.toLowerCase() || '';
    if (/^(gmial|gmal|gmil|gnail|gamil)\.com$|^yahooo\.|^yaho\.com$|^hotmal\.com$/.test(dom)) {
      return 'Invalid email domain spelling. Check your Gmail and try again.';
    }
  }
  if (authMethod === 'phone') {
    if (/[a-zA-Z]/.test(identifier)) return 'Invalid mobile number. Enter digits only.';
    const digits = String(identifier).replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      return 'Invalid mobile number. Enter a valid 10–15 digit number.';
    }
  }
  if (!password) return 'Enter your password.';
  if (password.length < 6) {
    return 'Password must be at least 6 characters.';
  }
  return '';
}

function showAuth() { const h=$('authHost'); if(h) h.hidden=false; }
function hideAuth() { const h=$('authHost'); if(h) h.hidden=true; setAuthMsg(''); hideVerifyBox(); hideOtpBox(); }

let pendingOtpSession = null;
function setOtpMsg(msg, ok = false) {
  const el = $('authOtpMsg');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'auth-msg' + (ok ? ' ok' : '') + (msg ? ' show' : '');
}
function setOtpBusy(busy, label = 'VERIFY OTP') {
  const b = $('btnAuthOtpVerify');
  if (!b) return;
  b.classList.toggle('busy', !!busy);
  b.disabled = !!busy;
  const t = b.querySelector('.auth-main-txt');
  if (t) t.textContent = label;
}
function showOtpBox(e164Phone) {
  const fb = $('authFormBody');
  const vb = $('authVerifyBox');
  const ob = $('authOtpBox');
  if (fb) fb.hidden = true;
  if (vb) vb.hidden = true;
  if (ob) ob.hidden = false;
  if ($('authTitle')) $('authTitle').textContent = 'Enter SMS OTP';
  if ($('authSub')) $('authSub').textContent = 'Verify your mobile number to access your cloud workspace.';
  if ($('authOtpPhone')) $('authOtpPhone').textContent = e164Phone || '';
  if ($('authOtpCode')) { $('authOtpCode').value = ''; setTimeout(() => $('authOtpCode')?.focus(), 50); }
  setOtpBusy(false, pendingOtpSession?.isSignUp ? 'VERIFY OTP · CREATE ACCOUNT' : 'VERIFY OTP · LOG IN');
  setOtpMsg('');
  showAuthScreen();
}
function hideOtpBox() {
  const fb = $('authFormBody');
  const ob = $('authOtpBox');
  if (fb && $('authVerifyBox')?.hidden !== false) fb.hidden = false;
  if (ob) ob.hidden = true;
  setOtpMsg('');
  setOtpBusy(false);
}

function setVerifyMsg(msg, ok = false) {
  const el = $('authVerifyMsg');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'auth-msg' + (ok ? ' ok' : '') + (msg ? ' show' : '');
}

function showVerifyBox(email) {
  const fb = $('authFormBody');
  const vb = $('authVerifyBox');
  if (fb) fb.hidden = true;
  if (vb) vb.hidden = false;
  if ($('authTitle')) $('authTitle').textContent = 'Verify your email';
  if ($('authSub')) $('authSub').textContent = 'Confirm your Gmail is real to unlock your cloud workspace.';
  if ($('authVerifyEmail')) $('authVerifyEmail').textContent = email || '';
  setVerifyMsg('');
  showAuthScreen();
}

function hideVerifyBox() {
  const fb = $('authFormBody');
  const vb = $('authVerifyBox');
  if (fb) fb.hidden = false;
  if (vb) vb.hidden = true;
  setVerifyMsg('');
}

function showAuthScreen() {
  document.documentElement.classList.remove('lock');
  if (!$('introHost')) document.documentElement.classList.remove('intro');
  const mainApp = document.querySelector('main.app');
  if (mainApp) mainApp.removeAttribute('inert');
  showAuth();
}

function resetWorkspaceForSwitch(newUid = '') {
  try {
    const prevUid = localStorage.getItem('jarvis_active_uid') || '';
    if (prevUid !== (newUid || '')) {
      Store.resetAccountWorkspace();
      try { Vault.importAll('{}'); } catch {}
      try { Drive.disconnect(); } catch {}
      cloudRestoreDone = false;
      vaultRestoreTried = false;
      vaultCloudHash = '';
      apiTestBanner = { msg: '', cls: '' };
      if (newUid) localStorage.setItem('jarvis_active_uid', newUid);
      else localStorage.removeItem('jarvis_active_uid');
    }
  } catch {}
}

function finishBootLoader() {
  const introHost = $('introHost');
  if (!introHost) {
    document.documentElement.classList.remove('intro');
    return;
  }
  const bootEl = $('boot');
  if (bootEl) bootEl.classList.add('out');
  setTimeout(() => {
    try { introHost.remove(); } catch {}
    document.documentElement.classList.remove('intro');
  }, 320);
}


let cloudRestoreDone = false;
let cloudRestorePromise = null;
// Filled by the login handler when its workspace check already downloaded the
// account document, so entering the app does not read Firestore twice.
let prefetchedCloudData = null;
// Cloud restore must finish before this device writes anything back. Otherwise
// a fresh install (empty local storage) can overwrite the account's real cloud
// workspace before the download completes — the reason restored data went
// missing.
async function syncCloudToLocal() {
  if (cloudRestorePromise) return cloudRestorePromise;
  cloudRestoreDone = false;
  cloudRestorePromise = (async () => {
    let readSucceeded = false;
    try {
      // Cloud must never block the app. If it is slow, try once more; when it
      // still fails, keep cloud writes locked so local emptiness cannot
      // destroy the account data. The Storage tool can retry later.
      let data = prefetchedCloudData;
      prefetchedCloudData = null;
      if (data && typeof data === 'object') readSucceeded = true;
      else data = null;
      for (let attempt = 0; attempt < 2 && data === null; attempt++) {
        let timedOut = false;
        try {
          data = await Promise.race([
            Auth.loadUserData(),
            new Promise((resolve) => setTimeout(() => { timedOut = true; resolve(null); }, attempt ? 8000 : 6000)),
          ]);
          if (!timedOut) readSucceeded = true;
        } catch (e) {
          console.warn('cloud load failed', e);
          data = null;
        }
        if (timedOut && attempt === 0) await new Promise(r => setTimeout(r, 400));
        if (!timedOut) break;
      }
      if (!data) return false;
      if (data.settings && typeof data.settings === 'object') {
        Store.updateSettings({ ...data.settings, apiKey: data.settings.apiKey || '' });
      }
      if (Array.isArray(data.sessions) && data.sessions.length) {
        localStorage.setItem('jarvis_agent_v2_sessions', JSON.stringify(data.sessions));
      }
      if (data.activeSessionId) localStorage.setItem('jarvis_agent_v2_activeSessionId', JSON.stringify(data.activeSessionId));
      if (Array.isArray(data.memories)) localStorage.setItem('jarvis_agent_v2_memories', JSON.stringify(data.memories));
      if (Array.isArray(data.tasks)) localStorage.setItem('jarvis_agent_v2_tasks', JSON.stringify(data.tasks));
      if (data.driveClientId && !Drive.clientId()) Drive.setClientId(data.driveClientId);
      // Restore the Drive session after an app update / local data wipe.
      if (data.driveToken) {
        try { Drive.restoreToken(data.driveToken); } catch {}
      }
      return true;
    } catch (e) {
      console.warn('cloud load failed', e);
      return false;
    } finally {
      // Only unlock saving when the cloud read actually completed. A network
      // failure keeps writes locked instead of replacing cloud data with an
      // empty local workspace.
      cloudRestoreDone = readSucceeded;
      cloudRestorePromise = null;
    }
  })();
  return cloudRestorePromise;
}
let cloudSaveTimer = null;
let vaultCloudHash = '';
let vaultRestoreTried = false;

function vaultHash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return h + ':' + text.length;
}

/** Back up JARVIS STORAGE files to the account (separate Firestore doc). */
async function backUpVaultToCloud() {
  try {
    if (!Vault.hasFiles()) return;
    const json = Vault.exportAll();
    const size = (typeof Blob !== 'undefined') ? new Blob([json]).size : json.length;
    // A doc is limited to 1 MB. Bigger vaults go to Google Drive or a manual
    // export instead of risking the main account data.
    if (size > 800000) return;
    const h = vaultHash(json);
    if (h === vaultCloudHash) return;
    await Auth.saveFiles(json);
    vaultCloudHash = h;
  } catch (e) { console.warn('vault cloud backup failed', e); }
}

/** After a fresh install / new device, pull the account's project files. */
async function restoreVaultFromCloud() {
  if (vaultRestoreTried) return false;
  vaultRestoreTried = true;
  if (Vault.hasFiles()) return false;
  try {
    const json = await Promise.race([
      Auth.loadFiles(),
      new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    if (!json) return false;
    const res = Vault.importAll(json);
    if (res.ok) {
      vaultCloudHash = vaultHash(json);
      try { window.__jarvisRefreshStorage?.(); } catch {}
    }
    return res.ok;
  } catch { return false; }
}

let _vaultMirrorTimer = null;
window.__jarvisVaultChanged = () => {
  try { scheduleCloudSave(); } catch {}
  try { window.__jarvisRefreshStorage?.(); } catch {}
  try {
    clearTimeout(_vaultMirrorTimer);
    _vaultMirrorTimer = setTimeout(() => { try { window.__jarvisMirrorDrive?.(); } catch {} }, 1200);
  } catch {}
};

// Mirror every JARVIS vault file into the SAME folder hierarchy in Google Drive.
// /projects/<name>/... -> Projects/<name>/...  (one folder per project, no mixing)
// /data|notes|exports/... -> App Data/<same folder>/...
let _driveMirrorRunning = false;
window.__jarvisMirrorDrive = async () => {
  if (_driveMirrorRunning || !Drive.connected()) return;
  _driveMirrorRunning = true;
  try {
    const st = await Drive.ensureStructure();
    const appData = st.folders['App Data'] || st.root;
    const projects = st.folders['Projects'] || st.root;
    const out = [];
    const walk = (dir) => {
      for (const e of Vault.list(dir)) {
        if (e.dir) walk(e.path);
        else {
          const f = Vault.read(e.path);
          if (f) out.push(f);
        }
      }
    };
    walk('/');
    for (const f of out) {
      const seg = String(f.path).replace(/^\/+/, '').split('/').filter(Boolean);
      const isProject = seg[0] === 'projects';
      const chain = isProject ? seg.slice(1) : seg;
      const name = chain.pop();
      if (!name) continue;
      const base = isProject ? projects : appData;
      try {
        const parent = chain.length ? await Drive.ensurePath(base, chain.join('/')) : base;
        await Drive.upload(name, f.text, parent);
      } catch {}
    }
    const snapshot = {
      savedAt: Date.now(),
      settings: Store.getSettings(),
      sessions: JSON.parse(localStorage.getItem('jarvis_agent_v2_sessions') || '[]'),
      activeSessionId: JSON.parse(localStorage.getItem('jarvis_agent_v2_activeSessionId') || 'null'),
      memories: JSON.parse(localStorage.getItem('jarvis_agent_v2_memories') || '[]'),
      tasks: JSON.parse(localStorage.getItem('jarvis_agent_v2_tasks') || '[]'),
    };
    try { await Drive.upload('jarvis-appdata.json', JSON.stringify(snapshot, null, 2), appData); } catch {}
    try { window.__jarvisRefreshStorage?.(); } catch {}
  } catch {} finally { _driveMirrorRunning = false; }
};

// Reverse direction: anything stored directly in Drive must also appear in
// JARVIS STORAGE. Only downloads files whose text actually differs, so the
// mirror above and this importer never ping-pong.
let _driveSyncRunning = false;
window.__jarvisSyncFromDrive = async () => {
  if (_driveSyncRunning || !Drive.connected()) return 0;
  _driveSyncRunning = true;
  let count = 0;
  const put = async (vpath, item) => {
    try {
      const text = await Drive.download(item.id);
      const cur = Vault.read(vpath);
      if (cur && cur.text === text) return;
      Vault.mkdir(vpath.slice(0, vpath.lastIndexOf('/')) || '/');
      Vault.write(vpath, text);
      count++;
    } catch {}
  };
  const walk = async (folderId, prefix, depth) => {
    if (depth > 6) return;
    let items = [];
    try { items = await Drive.list(folderId, { force: true }); } catch { return; }
    for (const it of items) {
      if (it.dir) await walk(it.id, prefix + '/' + it.name, depth + 1);
      else if (it.name !== 'jarvis-appdata.json') await put(prefix + '/' + it.name, it);
    }
  };
  try {
    const st = await Drive.ensureStructure();
    await walk(st.folders['Projects'] || st.root, '/projects', 0);
    const ad = st.folders['App Data'] || st.root;
    let adItems = [];
    try { adItems = await Drive.list(ad, { force: true }); } catch {}
    for (const it of adItems) {
      if (it.dir) await walk(it.id, '/' + it.name, 0);
      else if (it.name !== 'jarvis-appdata.json') await put('/data/' + it.name, it);
    }
    if (count) { try { window.__jarvisRefreshStorage?.(); } catch {} }
  } catch {} finally { _driveSyncRunning = false; }
  return count;
};

async function flushCloudSave() {
  if (!Auth.currentUser()) return false;
  if (!cloudRestoreDone) return false;
  clearTimeout(cloudSaveTimer);
  try {
    const sessions = JSON.parse(localStorage.getItem('jarvis_agent_v2_sessions') || '[]');
    const activeSessionId = JSON.parse(localStorage.getItem('jarvis_agent_v2_activeSessionId') || 'null');
    const memories = JSON.parse(localStorage.getItem('jarvis_agent_v2_memories') || '[]');
    const tasks = JSON.parse(localStorage.getItem('jarvis_agent_v2_tasks') || '[]');
    // Voice fingerprints are private to this phone; never send them to the
    // cloud account. Everything else (including the API key) restores.
    const settingsForCloud = { ...Store.getSettings() };
    delete settingsForCloud.voiceProfiles;
    // Drive session is cloud-backed so an app update / local data wipe does not
    // force the user to sign in to JARVIS STORAGE again.
    const driveToken = Drive.exportToken?.() || null;
    await Auth.saveUserData({ settings: settingsForCloud, sessions, activeSessionId, memories, tasks, driveToken });
    await backUpVaultToCloud();
    try { window.__jarvisMirrorDrive?.(); } catch {}
    return true;
  } catch (e) {
    console.warn('cloud save failed', e);
    return false;
  }
}

function scheduleCloudSave() {
  if (!Auth.currentUser() || !cloudRestoreDone) return;
  clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(() => { flushCloudSave().catch(() => {}); }, 800);
}

// A fresh Drive sign-in must be cloud-backed immediately so a later app update
// can restore the session without asking the user to sign in again.
window.addEventListener('jarvis-drive-token', () => { scheduleCloudSave(); });

async function handleAuthSubmit() {
  if ($('btnAuthSubmit')?.classList.contains('busy')) return;
  const identifier = $('authId').value.trim();
  const password = $('authPass').value;
  const invalid = validateAuthInput(identifier, password);
  if (invalid) { setAuthMsg(invalid); return; }
  if (authMode === 'signup') {
    const pass2 = $('authPass2')?.value || '';
    if (password !== pass2) {
      setAuthMsg('Passwords do not match. Re-enter the same password.');
      return;
    }
  }

  setAuthBusy(true, authMode === 'login' ? 'LOGGING IN…' : 'CREATING…');
  setAuthMsg(authMode === 'login' ? 'Signing in…' : 'Creating your account…', true);
  authSubmitInFlight = true;
  try {
    if (!Auth.ready) await Auth.init();
    let signedIn = null;
    if (authMode === 'login') {
      signedIn = await Auth.signIn({ method: authMethod, identifier, password });
      const alreadyKnown = await isKnownIdentifier(authMethod, identifier);
      if (!alreadyKnown) {
        let data;
        try {
          data = await Promise.race([
            Auth.loadUserData(),
            new Promise((resolve) => setTimeout(() => resolve(undefined), 700)),
          ]);
        } catch (e) { data = undefined; }
        if (data === null || (data && !workspaceLooksReal(data))) {
          try { await Auth.signOut(); } catch {}
          _authHandledUser = false;
          throw Object.assign(
            new Error(authMethod === 'phone'
              ? 'No saved account found for this mobile number. Tap "Create an account" if it is new.'
              : 'No saved account found for this Gmail address. Tap "Create an account" if it is new.'),
            { code: 'auth/user-not-found' }
          );
        }
        if (data && typeof data === 'object') prefetchedCloudData = data;
      }
    } else {
      if (authMethod === 'phone') {
        setAuthBusy(true, 'SENDING OTP…');
        setAuthMsg('Sending SMS verification code…', true);
        const e164 = await Auth.sendPhoneOtp(identifier);
        pendingOtpSession = { identifier, password, e164, isSignUp: true };
        authSubmitInFlight = false;
        setAuthBusy(false);
        showOtpBox(e164);
        return;
      }
      signedIn = await Auth.signUp({ method: authMethod, identifier, password });
    }
    await rememberIdentifier(authMethod, identifier);
    if (signedIn?.uid) resetWorkspaceForSwitch(signedIn.uid);
    authSubmitInFlight = false;
    setAuthBusy(false);
    bindAuthListener();
    setAuthMsg('Signed in. Loading your workspace…', true);
    if (signedIn) handleAuthUser(signedIn);
  } catch (e) {
    authSubmitInFlight = false;
    const known = await isKnownIdentifier(authMethod, identifier);
    setAuthMsg(authErrorText(e, authMethod, known));
    setAuthBusy(false);
  }
}

// Anything a real, used account has in its Firestore document. Old accounts
// created automatically by the former signInOrCreate path have none of this.
function workspaceLooksReal(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.accountKind === 'registered' || data.workspaceAt) return true;
  if (data.settings && (data.settings.apiKey || data.settings.voicePersona || data.settings.coreModel)) return true;
  if (Array.isArray(data.memories) && data.memories.length) return true;
  if (Array.isArray(data.tasks) && data.tasks.length) return true;
  if (Array.isArray(data.sessions)
    && data.sessions.some(s => Array.isArray(s?.messages) && s.messages.length)) return true;
  return false;
}

function initAuthUI() {
  document.querySelectorAll('[data-auth-tab]').forEach(b => b.addEventListener('click', () => {
    const idEl = $('authId');
    if (idEl) authDraftId[authMethod] = idEl.value;
    authMethod = b.dataset.authTab;
    if (idEl) idEl.value = authDraftId[authMethod] || '';
    updateAuthUI();
  }));
  $('btnAuthToggle')?.addEventListener('click', () => {
    authMode = authMode === 'login' ? 'signup' : 'login';
    updateAuthUI();
    $('authId')?.focus();
  });
  $('btnAuthSubmit')?.addEventListener('click', handleAuthSubmit);
  $('btnAuthEye')?.addEventListener('click', () => {
    const p = $('authPass');
    const eye = $('btnAuthEye');
    if (!p || !eye) return;
    const show = p.type === 'password';
    p.type = show ? 'text' : 'password';
    eye.classList.toggle('on', show);
    eye.setAttribute('aria-pressed', show ? 'true' : 'false');
    eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });
  $('authPass')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleAuthSubmit(); });
  $('authId')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('authPass')?.focus(); } });
  $('btnAuthVerifyCheck')?.addEventListener('click', async () => {
    const btn = $('btnAuthVerifyCheck');
    if (btn) btn.disabled = true;
    setVerifyMsg('Checking verification…', true);
    try {
      const ok = await Auth.checkEmailVerified();
      if (!ok) {
        setVerifyMsg('Not verified yet. Open the link in your Gmail inbox, then tap again.');
        return;
      }
      const u = Auth.currentUser();
      if (u) {
        await Auth.saveProfile(u, { workspaceAt: Date.now(), emailVerified: true }).catch(() => {});
        resetWorkspaceForSwitch(u.uid);
        hideVerifyBox();
        _authHandledUser = false;
        handleAuthUser(u);
      }
    } catch (e) {
      setVerifyMsg(e?.message || 'Could not verify yet.');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('btnAuthVerifyResend')?.addEventListener('click', async () => {
    try {
      await Auth.resendVerification();
      setVerifyMsg('Verification link resent! Check Inbox & Spam.', true);
    } catch (e) {
      setVerifyMsg(authErrorText(e, 'gmail'));
    }
  });
  $('btnAuthVerifyBack')?.addEventListener('click', async () => {
    try { await Auth.signOut(); } catch {}
    hideVerifyBox();
    updateAuthUI();
  });
  const submitOtpCode = async () => {
    const code = ($('authOtpCode')?.value || '').replace(/\D/g, '');
    if (code.length < 4) { setOtpMsg('Enter the 6-digit SMS OTP code.'); return; }
    if (!pendingOtpSession) { setOtpMsg('OTP session missing. Go back and try again.'); return; }
    setOtpBusy(true, 'VERIFYING…');
    setOtpMsg('Verifying OTP code…', true);
    authSubmitInFlight = true;
    try {
      const signedIn = await Auth.confirmPhoneOtp({
        otp: code,
        identifier: pendingOtpSession.identifier,
        password: pendingOtpSession.password,
        isSignUp: !!pendingOtpSession.isSignUp,
      });
      await rememberIdentifier('phone', pendingOtpSession.identifier);
      if (signedIn?.uid) resetWorkspaceForSwitch(signedIn.uid);
      pendingOtpSession = null;
      authSubmitInFlight = false;
      bindAuthListener();
      setOtpMsg('Verified! Loading your workspace…', true);
      setOtpBusy(false);
      hideOtpBox();
      if (signedIn) handleAuthUser(signedIn);
    } catch (e) {
      authSubmitInFlight = false;
      setOtpBusy(false, pendingOtpSession?.isSignUp ? 'VERIFY OTP · CREATE ACCOUNT' : 'VERIFY OTP · LOG IN');
      setOtpMsg(authErrorText(e, 'phone'));
    }
  };
  $('btnAuthOtpVerify')?.addEventListener('click', submitOtpCode);
  $('authOtpCode')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitOtpCode(); });
  $('btnAuthOtpResend')?.addEventListener('click', async () => {
    if (!pendingOtpSession?.identifier) return;
    setOtpMsg('Resending SMS OTP…', true);
    try {
      const e164 = await Auth.sendPhoneOtp(pendingOtpSession.identifier);
      pendingOtpSession.e164 = e164;
      setOtpMsg('New OTP sent! Check your SMS messages.', true);
    } catch (e) {
      setOtpMsg(authErrorText(e, 'phone'));
    }
  });
  $('btnAuthOtpBack')?.addEventListener('click', async () => {
    pendingOtpSession = null;
    authSubmitInFlight = false;
    try { Auth.clearRecaptcha?.(); } catch {}
    hideOtpBox();
    updateAuthUI();
  });
  updateAuthUI();
}

function init() {
  HUD.initLayoutScaling();
  HUD.initRain($('rainCanvas'));
  HUD.initTelemetry();

  renderModes();
  renderExecLog();
  renderChatMessages();
  updateChatHeaderControls();
  updateTasksBadge();
  renderSettings();
  renderDrawer();
  setChatStatus(Store.getSettings().apiKey ? 'ready' : 'unavailable');

  HUD.initBootAndLock(() => {
    HUD.log('CORE ONLINE · ' + Store.getSettings().coreModel.toUpperCase(), 'ok');
    HUD.log('VOICE ENGINE · ' + Store.getSettings().liveModel.toUpperCase(), 'ok');
    if (!Store.getSettings().apiKey) {
      HUD.log('TAP GEAR ICON TO ADD GEMINI API KEY', 'warn');
    }
  });

  // Auto-connect saved Gemini API key & pre-warm voice socket in parallel.
  setTimeout(() => {
    try {
      const cfg = Store.getSettings();
      if (cfg.apiKey && cfg.apiKey !== _apiTestedKey) {
        runApiTest(true);
      }
      if (cfg.apiKey && cfg.autoSpeak && cfg.ttsEngine === 'gemini') {
        LiveTts.preconnect();
      }
    } catch { /* ignore */ }
  }, 450);

  // Playback state sync
  AudioEngine.onPlaybackIdle(() => {
    const stopBtn = $('btnStopVoice');
    if (stopBtn) stopBtn.hidden = true;
    if (!isChatBusy && !isRecordingClip) {
      setChatStatus(Store.getSettings().apiKey ? 'ready' : 'unavailable');
    }
  });
  GeminiTTS.onStateChange = (speaking) => {
    const stopBtn = $('btnStopVoice');
    if (stopBtn) stopBtn.hidden = !speaking && !AudioEngine.isPlaying();
    if (speaking) setChatStatus('speaking');
    else if (!isChatBusy && !AudioEngine.isPlaying()) {
      setChatStatus(Store.getSettings().apiKey ? 'ready' : 'unavailable');
    }
  };
  GeminiTTS.onError = (err) => {
    if (err?.status === 429) return; // handled by onQuota (no scary toast)
    const msg = friendlyApiError(err);
    const isAuthErr = err?.status === 400 || err?.status === 401 || err?.status === 403 || /api key/i.test(msg);
    if (!isAuthErr) return; // transient TTS fallback never spams error panel
    HUD.log('[ERR TTS] ' + msg, 'err');
    toast(msg, 7000);
  };
  GeminiTTS.onQuota = () => {
    HUD.log('[SYS] GEMINI TTS QUOTA REACHED — REALTIME VOICE', 'warn');
    toast('Voice limit reached. Switching to realtime voice.', 6000);
  };
  GeminiTTS.liveSpeak = (text, opts) => LiveTts.speak(text, opts);
  GeminiTTS.liveStop = () => LiveTts.stop();

  Store.subscribe((topic) => {
    if (topic === 'settings') {
      const cfg = Store.getSettings();
      if (cfg.voicePersona !== chatLiveCfg.voicePersona || cfg.lang !== chatLiveCfg.lang) {
        chatLiveCfg = { voicePersona: cfg.voicePersona, lang: cfg.lang };
        // The realtime session keeps the voice it was opened with. Without
        // this, switching JARVIS → MYRAA kept speaking with the old male
        // voice until the whole page was reloaded.
        try { chatLive?.stop(); } catch {}
        chatLive = null;
        chatLiveReady = null;
        chatLivePrimed = false;
        chatLiveBlockedUntil = 0;
        try { GeminiTTS.stop(); } catch {}
        LiveTts.close();
        // An open realtime call keeps the voice it connected with. Restart it
        // silently so a new JARVIS/MYRAA choice is heard immediately.
        if (liveSession) {
          stopLiveVoiceCall(false)
            .then(() => setTimeout(() => { if (!liveSession) startLiveVoiceCall(true); }, 200))
            .catch(() => {});
        }
        if (cfg.apiKey && cfg.autoSpeak && cfg.ttsEngine === 'gemini') {
          LiveTts.preconnect();
        }
      }
      renderModes();
      updateChatHeaderControls();
      renderSettings();
      if (!isChatBusy) setChatStatus(Store.getSettings().apiKey ? 'ready' : 'unavailable');
    } else if (topic === 'exec') {
      renderExecLog();
    } else if (topic === 'tasks') {
      updateTasksBadge();
      if ($('drawerView').classList.contains('open')) renderDrawer();
    } else if (topic === 'memories' || topic === 'sessions') {
      if ($('drawerView').classList.contains('open')) renderDrawer();
    }
    if (topic === 'settings' || topic === 'sessions' || topic === 'memories' || topic === 'tasks') {
      scheduleCloudSave();
    }
  });

  // Mode selection (HUD & Chat)
  const onModeClick = (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    Store.updateSettings({ agentMode: b.dataset.mode });
    HUD.log('MODE -> ' + AGENT_MODES[b.dataset.mode].badge, 'ok');
  };
  $('hudModes')?.addEventListener('click', onModeClick);
  $('chatModes')?.addEventListener('click', onModeClick);

  // HUD quick command
  const handleCommand = (raw) => {
    const t = String(raw || '').trim();
    const low = t.toLowerCase();
    if (!t) return false;
    if (low === 'mute' || low === 'mic mute' || low === 'mute mic' || low === 'mute ai') {
      micKeepListening = false;
      AudioEngine.setMicMuted(true);
      GeminiTTS.stop();
      try { chatLive?.interrupt(); } catch {}
      AudioEngine.interruptPlayback();
      HUD.log('[CMD] MUTED (mic + AI voice)', 'warn');
      toast('Muted (mic + AI voice).');
      return true;
    }
    if (low === 'unmute' || low === 'unmute mic') {
      AudioEngine.setMicMuted(false);
      HUD.log('[CMD] MIC UNMUTED', 'ok');
      toast('Mic unmuted.');
      return true;
    }
    if (low === 'mic on') {
      toggleHomeMic();
      return true;
    }
    if (low === 'mic off') {
      micKeepListening = false;
      stopDictationWatch(); isRecordingClip = false;
      if (AudioEngine.isMicActive()) { AudioEngine.stopMicStream(); }
      $('btnMicDock')?.classList.remove('live');
      if ($('hudVoiceStat')) $('hudVoiceStat').textContent = 'Mic off';
      HUD.log('[CMD] MIC OFF', 'warn');
      toast('Mic off.');
      return true;
    }
    if (low === 'stop' || low === 'stop voice' || low === 'voice off') {
      GeminiTTS.stop();
      try { chatLive?.interrupt(); } catch {}
      AudioEngine.interruptPlayback();
      HUD.log('[CMD] VOICE STOPPED', 'warn');
      toast('Voice stopped.');
      return true;
    }
    if (low === 'voice on') {
      Store.updateSettings({ autoSpeak: true });
      if (Store.getSettings().ttsEngine === 'gemini') LiveTts.preconnect();
      HUD.log('[CMD] AUTO-SPEAK ON', 'ok');
      toast('Auto-speak on.');
      return true;
    }
    return false;
  };

  const sendHudCmd = () => {
    const inp = $('hudCmd');
    const txt = inp?.value.trim();
    // Keep the current view: submitting a command from the HUD command
    // input must not force the Chat view open.
    if (txt) {
      inp.value = '';
      // Commands typed in the command panel are executed locally and shown
      // in the HUD log (not in chat history).
      if (handleCommand(txt)) return;
      submitChatText(txt);
    }
  };
  $('hudSendBtn')?.addEventListener('click', sendHudCmd);
  $('hudCmd')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendHudCmd(); }
  });

  // ===== Home feature bar: full-screen Terminal / Browser / Storage =====
  const toolSheet = $('toolSheet');
  let activeToolSheet = '';
  const isSheetActive = (name) => !!toolSheet && !toolSheet.hidden && activeToolSheet === name;
  const clearViewerResources = () => {
    if (fm.viewer?.blobUrl?.startsWith('blob:')) { try { URL.revokeObjectURL(fm.viewer.blobUrl); } catch {} }
    if (fm.viewer?.imageUrl?.startsWith('blob:')) { try { URL.revokeObjectURL(fm.viewer.imageUrl); } catch {} }
  };
  const resetViewerState = () => {
    clearViewerResources();
    fm._viewReq = (fm._viewReq || 0) + 1;
    fm.preview = null;
    fm.viewer = null;
    fm.archive = null;
  };
  const closeTool = () => {
    if (!toolSheet) return;
    // The sign/prepare panel belongs to JARVIS STORAGE only — never leave it
    // hanging around (or blocking anything) when the tool sheet is closed.
    try { cancelDrivePanel(false); } catch {}
    resetViewerState();
    fm.menu = null;
    activeToolSheet = '';
    toolSheet.hidden = true;
    const tb = $('toolBody');
    if (tb) { tb.classList.remove('is-storage-list'); tb.innerHTML = ''; }
  };
  const openTool = (title, html) => {
    if (!toolSheet) return;
    activeToolSheet = String(title || '');
    if (activeToolSheet !== 'STORAGE') {
      try { cancelDrivePanel(false); } catch {}
    }
    if ($('toolTitle')) $('toolTitle').textContent = title;
    const tb = $('toolBody');
    if (tb) {
      tb.classList.remove('is-storage-list');
      tb.innerHTML = html;
      tb.scrollTop = 0;
    }
    toolSheet.hidden = false;
  };
  $('btnToolClose')?.addEventListener('click', closeTool);

  window.__jarvisVaultRemoveTool = (toolId) => {
    if (!toolId) return;
    try { Vault.remove('/tools/' + String(toolId).replace(/[\/\\]/g, '_')); } catch {}
  };

  const execLines = () => {
    const rows = Store.getExecLog().slice(0, 30);
    if (!rows.length) return '<div class="tool-log" id="toolTerm"><span class="tool-note">No commands yet. Type a command below.</span></div>';
    return '<div class="tool-log" id="toolTerm">' + rows.map(r => {
      const cls = r.status === 'err' ? 'err' : r.status === 'ok' ? 'ok' : r.status === 'running' ? 'warn' : '';
      const detail = r.detail ? ' · ' + r.detail : '';
      const ms = r.ms ? ' · ' + r.ms + 'ms' : '';
      return `<div class="${cls}">> ${escapeHtml(r.title || r.type || 'cmd')}${escapeHtml(detail)}${ms}</div>`;
    }).join('') + '</div>';
  };

  const bindTerminalTool = () => {
    const inp = $('toolCmd');
    const send = () => {
      const txt = (inp?.value || '').trim();
      if (!txt) return;
      inp.value = '';
      const handled = handleCommand(txt);
      const log = $('toolTerm');
      if (log) {
        const line = document.createElement('div');
        line.className = handled ? 'ok' : '';
        line.textContent = handled ? '> ' + txt + ' · done' : '> ' + txt + ' · sent to agent';
        log.appendChild(line);
        log.scrollTop = log.scrollHeight;
      }
      if (!handled) { closeTool(); submitChatText(txt); }
    };
    $('btnToolCmd')?.addEventListener('click', send);
    inp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    try { inp?.focus({ preventScroll: true }); } catch { try { inp?.focus(); } catch {} }
  };

  $('btnTopTerminal')?.addEventListener('click', () => {
    openTool('TERMINAL', `
      ${execLines()}
      <div class="tool-row" style="margin-top:10px">
        <input id="toolCmd" type="text" placeholder="Type a command or question…" autocomplete="off" autocapitalize="none">
        <button type="button" class="tool-btn primary" id="btnToolCmd">RUN</button>
      </div>
      <div class="tool-note">Local commands (mic on/off, mute, voice on/off) run here. Anything else goes to JARVIS chat.</div>`);
    bindTerminalTool();
  });

  $('btnTopBrowser')?.addEventListener('click', () => {
    openTool('BROWSER', `
      <div class="tool-row">
        <input id="toolUrl" type="url" placeholder="https://example.com" autocapitalize="none" spellcheck="false" value="https://www.google.com">
        <button type="button" class="tool-btn primary" id="btnToolGo">OPEN</button>
      </div>
      <div class="tool-actions" style="margin:0 0 9px">
        <button type="button" class="tool-btn" id="btnToolBack">‹ BACK</button>
        <button type="button" class="tool-btn" id="btnToolReload">RELOAD</button>
        <button type="button" class="tool-btn" id="btnToolExternal">OPEN IN BROWSER APP</button>
      </div>
      <iframe id="toolFrame" class="tool-frame" title="Browser preview" referrerpolicy="no-referrer"></iframe>
      <div class="tool-note">Some sites block being shown inside an app. If a page stays blank, use “Open in browser app”.</div>`);
    const urlEl = $('toolUrl');
    const frame = $('toolFrame');
    const full = (raw) => {
      let v = String(raw || '').trim();
      if (!v) return 'https://www.google.com';
      if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
      return v;
    };
    const go = () => {
      const u = full(urlEl?.value);
      if (urlEl) urlEl.value = u;
      if (frame) frame.src = u;
    };
    $('btnToolGo')?.addEventListener('click', go);
    urlEl?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    $('btnToolBack')?.addEventListener('click', () => { try { frame.contentWindow.history.back(); } catch { toast('Use the page’s own back button.'); } });
    $('btnToolReload')?.addEventListener('click', () => { if (frame) frame.src = frame.src; });
    $('btnToolExternal')?.addEventListener('click', () => {
      const u = full(urlEl?.value);
      try { window.open(u, '_blank', 'noopener'); } catch { location.href = u; }
    });
    go();
  });

  const renderToolsPanel = () => {
    openTool('TOOLS', ToolServer.renderHtml());
    ToolServer.bind($('toolBody'), () => { if (isSheetActive('TOOLS')) renderToolsPanel(); }, toast);
  };

  $('btnTopTools')?.addEventListener('click', () => {
    renderToolsPanel();
    // Verify installed tools against storage without hijacking other screens.
    try { ToolServer.verifyInstalled().then(changed => { if (changed && isSheetActive('TOOLS')) renderToolsPanel(); }).catch(() => {}); } catch {}
    // Always sync public catalog (no token required). This makes newly released tools appear without app update.
    ToolServer.syncRegistry().then(() => {
      if (isSheetActive('TOOLS')) {
        renderToolsPanel();
      }
    }).catch(() => {});
  });

  window.addEventListener('jarvis-tools-changed', (ev) => {
    if (ev?.detail?.action === 'uninstall' && ev?.detail?.driveFolderId) {
      fm.driveFiles = (fm.driveFiles || []).filter(f => f?.id !== ev.detail.driveFolderId);
    }
    if (isSheetActive('STORAGE') && fm.root === 'jarvis' && Drive.connected() && !fm.drivePreparing) {
      loadDriveFolder(fm.driveFolderId || null, true);
    }
  });

  // ---------- STORAGE (file manager) ----------
  const fm = {
    root: 'jarvis',
    path: '/',
    mobilePath: '',
    mobileGranted: false,
    mobileIsNative: false,
    driveFiles: [],
    showingDrive: false,
    preview: null,
    // Dedicated full-screen viewer state (text/image/archive), never an inline
    // box inside the folder list.
    viewer: null,
    archive: null,
    drivePath: [],
    driveFolderId: null,
    driveRootId: null,
    driveQuota: null,
    driveUser: null,
    driveLoading: false,
    drivePreparing: false,
    drivePrepareText: '',
    // In-storage floating panel state: '' | 'signing' | 'preparing' | 'failed' | 'busy'
    drivePanel: '',
    drivePanelTitle: '',
    drivePanelText: '',
    selected: null, // { source:'drive'|'jarvis'|'mobile', id/path, name, dir, mime, size }
    menu: null,
    sort: 'name', // 'name' | 'newest' | 'size'
  };

  // ---------- In-app dialogs ----------
  // Android WebView has no WebChromeClient, so window.prompt()/confirm() do
  // nothing there. Every storage action uses these real dialogs instead.
  let _fmDialogResolve = null;
  function fmDialogHost() {
    let dlg = $('fmDialog');
    if (!dlg) {
      dlg = document.createElement('div');
      dlg.id = 'fmDialog';
      dlg.className = 'fm-dialog';
      dlg.hidden = true;
      document.body.appendChild(dlg);
      dlg.addEventListener('click', (e) => {
        const b = e.target.closest('[data-fm-dlg]');
        if (!b) return;
        const ok = b.dataset.fmDlg === 'ok';
        const input = $('fmDialogInput');
        fmResolveDialog(ok ? (input ? input.value : true) : (input ? null : false));
      });
      dlg.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const input = $('fmDialogInput');
          fmResolveDialog(input ? input.value : true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          fmResolveDialog($('fmDialogInput') ? null : false);
        }
      });
    }
    return dlg;
  }
  function fmResolveDialog(value) {
    const dlg = $('fmDialog');
    if (dlg) { dlg.hidden = true; dlg.innerHTML = ''; }
    const resolve = _fmDialogResolve;
    _fmDialogResolve = null;
    if (resolve) resolve(value);
  }
  function fmShowDialog({ title, message = '', value = '', placeholder = '', confirm = 'OK', cancel = 'CANCEL', danger = false, input = false }) {
    return new Promise((resolve) => {
      const dlg = fmDialogHost();
      if (_fmDialogResolve) { const prev = _fmDialogResolve; _fmDialogResolve = null; prev(input ? null : false); }
      _fmDialogResolve = resolve;
      dlg.innerHTML = `<div class="fm-dlg-card" role="dialog" aria-modal="true">
        <h4>${escapeHtml(title || '')}</h4>
        ${message ? `<p>${escapeHtml(message)}</p>` : ''}
        ${input ? `<input id="fmDialogInput" type="text" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" autocapitalize="off" spellcheck="false">` : ''}
        <div class="fm-dlg-actions">
          <button type="button" class="tool-btn" data-fm-dlg="cancel">${escapeHtml(cancel)}</button>
          <button type="button" class="tool-btn primary${danger ? ' danger' : ''}" data-fm-dlg="ok">${escapeHtml(confirm)}</button>
        </div>
      </div>`;
      dlg.hidden = false;
      if (input) setTimeout(() => { const el = $('fmDialogInput'); if (el) { try { el.focus(); el.select(); } catch {} } }, 40);
    });
  }
  const fmPrompt = (title, message, value = '') => fmShowDialog({ title, message, value, input: true });
  const fmConfirm = (title, message, danger = false) => fmShowDialog({
    title, message, danger, confirm: danger ? 'DELETE' : 'OK',
  });

  const FM_LAST_KEY = 'jarvis_storage_last_v1';
  function saveFmLast() {
    try {
      localStorage.setItem(FM_LAST_KEY, JSON.stringify({
        root: fm.root || '',
        drivePath: Array.isArray(fm.drivePath) ? fm.drivePath : [],
        driveFolderId: fm.driveFolderId || null,
        path: fm.path || '/',
        mobilePath: fm.mobilePath || '',
        at: Date.now(),
      }));
    } catch {}
  }
  function loadFmLast() {
    try { return JSON.parse(localStorage.getItem(FM_LAST_KEY) || 'null'); } catch { return null; }
  }

  const nativeStorage = () => (window.JarvisNative && typeof window.JarvisNative.listDir === 'function')
    ? window.JarvisNative : null;
  const nativeFileAction = (action, path, target = '') => {
    const nat = nativeStorage();
    if (!nat || typeof nat.fileAction !== 'function') throw new Error('This action needs the latest APK.');
    const res = JSON.parse(nat.fileAction(action, path, target));
    if (!res.ok) throw new Error(res.error || 'Action failed.');
    return res;
  };

  const fileIcon = (dir, name = '') => {
    if (dir) {
      return {
        cls: 'dir',
        html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
      };
    }
    const ext = (String(name).includes('.') ? String(name).split('.').pop() : '').toUpperCase();
    if (/^(APK)$/.test(ext)) return { cls: 'apk', html: 'APK' };
    if (/^(ZIP|RAR|7Z|TAR|GZ|JAR|AAR)$/.test(ext)) return { cls: 'zip', html: ext };
    if (/^(PNG|JPG|JPEG|WEBP|GIF|SVG|BMP)$/.test(ext)) return { cls: 'img', html: 'IMG' };
    if (/^(MP3|WAV|OGG|M4A|AAC|FLAC)$/.test(ext)) return { cls: 'aud', html: ext.slice(0, 4) };
    if (/^(MP4|MKV|MOV|WEBM|AVI)$/.test(ext)) return { cls: 'vid', html: ext.slice(0, 4) };
    if (/^(PDF|DOC|DOCX|TXT|MD|JSON|JS|TS|HTML|CSS|XML|CSV|YML|YAML|PY|JAVA|KT|SH|LOG)$/.test(ext)) return { cls: 'doc', html: ext.slice(0, 4) };
    return {
      cls: '',
      html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
    };
  };

  const renderFmRow = (attrs, dir, name, meta, arrow = '›', menuAttrs='') => {
    const ic = fileIcon(dir, name);
    return `<div class="fm-item${dir ? ' is-dir' : ''}" ${attrs}>
      <span class="fm-ico ${ic.cls}">${ic.html}</span>
      <span class="fm-name"><b>${escapeHtml(name)}</b><span>${meta}</span></span>
      <span class="fm-row-end">${dir ? '<span class="fm-row-chev" aria-hidden="true">›</span>' : ''}<button type="button" class="fm-more" ${menuAttrs} aria-label="File options">⋯</button></span>
    </div>`;
  };

  const fmDate = (ts) => {
    if (!ts) return '';
    try { return new Date(ts).toLocaleDateString(); } catch { return ''; }
  };

  const fmCrumb = (path) => {
    const parts = String(path || '/').split('/').filter(Boolean);
    return '<div class="fm-path"><span data-fm-crumb="/">STORAGE</span>' +
      parts.map((p, i) => `<span> / </span><span data-fm-crumb="/${parts.slice(0, i + 1).join('/')}">${escapeHtml(p)}</span>`).join('') +
      '</div>';
  };

  const fmEmpty = (msg) => `<div class="fm-empty">${msg}</div>`;
  const fmSkeleton = (n = 6) => Array.from({ length: n }, () =>
    `<div class="fm-skeleton-row"><i></i><span><b></b><small></small></span></div>`).join('');
  const fmSorted = (items) => {
    const arr = Array.isArray(items) ? [...items] : [];
    if (fm.sort === 'newest') arr.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    else if (fm.sort === 'size') arr.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
    else arr.sort((a, b) => (a.dir === b.dir ? 0 : a.dir ? -1 : 1) || String(a.name).localeCompare(String(b.name)));
    return arr;
  };

  // Minimal ZIP/APK reader: list entries from the central directory and read
  // one entry on demand. Works for ZIP, APK, JAR and other zip-based files.
  const isArchiveName = (name) => /\.(zip|apk|jar|aar|war|ipa|epub|odt|docx|xlsx|pptx|sketch|fig)$/i.test(String(name || ''));
  const isCodeName = (name) => {
    const s = String(name || '').trim();
    if (/\.(txt|md|markdown|json|js|mjs|cjs|ts|tsx|jsx|html?|css|scss|less|xml|svg|csv|log|py|java|kt|kts|sh|bash|yml|yaml|ini|cfg|conf|gradle|properties|sql|rb|go|rs|php|c|h|cpp|hpp|toml|env|gitignore|lock)$/i.test(s)) return true;
    return /^(readme|license|notice|changelog|makefile|dockerfile|procfile)$/i.test(s.split('/').pop() || '');
  };
  const isImageName = (name, mime = '') => /\.(png|jpe?g|gif|webp|svg|bmp|ico|heic)$/i.test(String(name || '')) || /^image\//i.test(String(mime || ''));
  const isAudioName = (name, mime = '') => /\.(mp3|wav|ogg|m4a|aac|flac|opus)$/i.test(String(name || '')) || /^audio\//i.test(String(mime || ''));
  const isVideoName = (name, mime = '') => /\.(mp4|webm|mkv|mov|m4v|avi)$/i.test(String(name || '')) || /^video\//i.test(String(mime || ''));
  const isPdfName = (name, mime = '') => /\.pdf$/i.test(String(name || '')) || /application\/pdf/i.test(String(mime || ''));
  const looksBinaryBytes = (bytes) => {
    const sampleLen = Math.min(bytes.length, 4096);
    if (!sampleLen) return false;
    let suspicious = 0;
    for (let i = 0; i < sampleLen; i++) {
      const b = bytes[i];
      if (b === 0) return true;
      if (b < 7 || (b > 13 && b < 32 && b !== 27)) suspicious++;
    }
    return (suspicious / sampleLen) > 0.12;
  };
  const hexPreview = (bytes, max = 256) => {
    const slice = bytes.subarray(0, max);
    const rows = [];
    for (let i = 0; i < slice.length; i += 16) {
      const chunk = slice.subarray(i, i + 16);
      const hex = Array.from(chunk).map(b => b.toString(16).padStart(2, '0')).join(' ');
      const asc = Array.from(chunk).map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.').join('');
      rows.push(`${i.toString(16).padStart(4, '0')}  ${hex.padEnd(47, ' ')}  ${asc}`);
    }
    return rows.join('\n') + (bytes.length > max ? `\n… (${formatBytes(bytes.length)} total)` : '');
  };
  const base64ToUint8 = (b64) => {
    const bin = atob(String(b64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };
  const saveBytesToDevice = (name, bytes, mime = 'application/octet-stream') => {
    const nat = nativeStorage();
    if (nat && typeof nat.writeDownloadBase64 === 'function') {
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const res = JSON.parse(nat.writeDownloadBase64(name, btoa(bin)));
      toast(res.ok ? `Saved to Download/${name}` : (res.error || 'Save failed.'));
      return;
    }
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
    toast(`Downloaded ${name}`);
  };

  function parseZipEntries(buf) {
    const dv = new DataView(buf);
    const len = buf.byteLength;
    let eocd = -1;
    for (let i = len - 22; i >= Math.max(0, len - 66000); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid ZIP/APK archive.');
    const count = dv.getUint16(eocd + 10, true);
    let off = dv.getUint32(eocd + 16, true);
    if (count === 0xffff || off === 0xffffffff) throw new Error('ZIP64 archives over 4 GB are not supported.');
    const entries = [];
    for (let i = 0; i < count; i++) {
      if (off + 46 > len || dv.getUint32(off, true) !== 0x02014b50) break;
      const method = dv.getUint16(off + 10, true);
      const compSize = dv.getUint32(off + 20, true);
      const rawSize = dv.getUint32(off + 24, true);
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const commentLen = dv.getUint16(off + 32, true);
      const localOff = dv.getUint32(off + 42, true);
      if (off + 46 + nameLen > len) break;
      const name = new TextDecoder().decode(new Uint8Array(buf, off + 46, nameLen));
      entries.push({ name, method, compSize, size: rawSize, localOff });
      off += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function readZipEntry(buf, entry) {
    const dv = new DataView(buf);
    if (entry.localOff + 30 > buf.byteLength) throw new Error('Corrupt archive entry header.');
    const nameLen = dv.getUint16(entry.localOff + 26, true);
    const extraLen = dv.getUint16(entry.localOff + 28, true);
    const start = entry.localOff + 30 + nameLen + extraLen;
    if (start < 0 || start + entry.compSize > buf.byteLength) throw new Error('Archive entry is truncated or out of range.');
    const comp = new Uint8Array(buf, start, entry.compSize);
    if (entry.method === 0) return comp;
    if (entry.method === 8) {
      if (typeof DecompressionStream !== 'function') throw new Error('This device WebView cannot decompress DEFLATE entries.');
      const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    throw new Error(`Unsupported ZIP compression method (${entry.method}).`);
  }

  // Floating sign-in / folder-create panel. It lives ONLY inside the JARVIS
  // STORAGE head box (never a global overlay) and always has a CLOSE button.
  const fmPanelHtml = () => {
    if (!fm.drivePanel) return '';
    const kind = fm.drivePanel;
    const failed = kind === 'failed' || kind === 'reconnect';
    const title = fm.drivePanelTitle || (
      kind === 'preparing' ? 'CREATING STORAGE FOLDERS'
        : kind === 'busy' ? 'WORKING…'
          : kind === 'reconnect' ? 'SESSION EXPIRED'
            : failed ? 'SIGN IN FAILED' : 'SIGNING IN WITH GOOGLE'
    );
    const text = fm.drivePanelText || (failed ? 'Google sign-in was not completed.' : 'Connecting to Google Drive…');
    return `
      <div class="fm-prepare-panel${failed ? ' failed' : ''}" role="status" aria-live="polite">
        ${failed
          ? '<span class="fm-prepare-bad" aria-hidden="true">!</span>'
          : '<span class="fm-prepare-spin" aria-hidden="true"></span>'}
        <div class="fm-prepare-copy">
          <b>${escapeHtml(title)}</b>
          <small>${escapeHtml(text)}</small>
        </div>
        <div class="fm-prepare-actions">
          ${kind === 'reconnect' ? '<button type="button" class="fm-prepare-retry" data-fm="drive-connect">RECONNECT</button>' : ''}
          <button type="button" class="fm-prepare-close" data-fm="drive-panel-close" aria-label="Close panel">CLOSE</button>
        </div>
      </div>`;
  };

  const mimeForName = (name) => {
    const ext = (String(name || '').split('.').pop() || '').toLowerCase();
    if (/^(png|jpe?g|webp|gif|bmp|svg|heic)$/.test(ext)) return 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
    if (/^(mp4|mkv|mov|webm|avi)$/.test(ext)) return 'video/' + ext;
    if (/^(mp3|wav|ogg|m4a|flac|aac)$/.test(ext)) return 'audio/' + ext;
    if (/^(pdf)$/.test(ext)) return 'application/pdf';
    if (/^(txt|md|json|js|ts|html|css|xml|csv|log|py|java|kt|sh|yml|yaml|ini)$/.test(ext)) return 'text/plain';
    return 'application/octet-stream';
  };

  const targetDriveFolderFor = async (name, mimeType, sourcePath = '', activeFolderId = null, activeFolderName = '') => {
    const st = await Drive.ensureStructure();
    let kind;
    if (/Android\/data\/ai\.antigem|jarvis[-_]?agent/i.test(String(sourcePath || ''))) {
      kind = 'App Data';
    } else {
      kind = Drive.classify(name, mimeType || mimeForName(name));
    }
    const systemNames = new Set(['jarvis storage', 'projects', 'models', '3d', '2d', 'app data', 'documents', 'media', 'images', 'audio', 'video', 'downloads', 'backups', 'tools']);
    if (activeFolderId && activeFolderId !== st.root && activeFolderName && !systemNames.has(String(activeFolderName).toLowerCase())) {
      return { folder: activeFolderId, kind: activeFolderName };
    }
    const folder = st.folders[kind] || st.folders[kind.split('/')[0]] || st.root;
    return { folder, kind };
  };

  // Show the uploaded file immediately in the exact Drive subfolder hierarchy.
  const showUploadedInDrive = (folder, kind) => {
    const stFolders = Drive._lastFolders || {};
    if (String(kind).includes('/')) {
      const [pName, cName] = String(kind).split('/');
      fm.drivePath = stFolders[pName]
        ? [{ id: stFolders[pName], name: pName }, { id: folder, name: cName }]
        : [{ id: folder, name: kind }];
    } else {
      fm.drivePath = folder === fm.driveRootId ? [] : [{ id: folder, name: kind }];
    }
    fm.driveFolderId = folder;
    fm.preview = null; fm.viewer = null; fm.archive = null;
    if (fm.root === 'jarvis') loadDriveFolder(folder, true);
    else openStorage('jarvis', true);
  };

  const renderJarvisFiles = () => {
    const connected = Drive.connected();
    if (!connected) return renderDrivePanel();

    // App-generated index records are internal — never clutter the STORAGE view.
    const inTools = (fm.drivePath || []).some(p => /^tools$/i.test(String(p.name || '')));
    const entries = fmSorted(fm.driveFiles).filter(f => {
      const n = String(f.name || '').toLowerCase();
      if (n === 'skill-index.json' || n === '_index.json') return false;
      if (n === 'index.json' && inTools) return false;
      return true;
    });
    const rows = entries.length ? entries.map(f => renderFmRow(
      `data-fm-drive="${escapeHtml(f.id)}" data-fm-drive-name="${escapeHtml(f.name)}" data-fm-dir="${f.dir ? 1 : 0}" data-fm-mime="${escapeHtml(f.mimeType || '')}" data-fm-size="${Number(f.size||0)}"`,
      f.dir,
      f.name,
      `${f.dir ? 'Folder' : formatBytes(f.size)}${f.updatedAt ? ' · ' + fmDate(f.updatedAt) : ''}`,
      f.dir ? '›' : '⇩',
      `data-fm-menu="drive" data-fm-id="${escapeHtml(f.id)}" data-fm-name="${escapeHtml(f.name)}" data-fm-dir="${f.dir ? 1 : 0}" data-fm-mime="${escapeHtml(f.mimeType || '')}" data-fm-size="${Number(f.size||0)}"`
    )).join('') : (fm.driveLoading || fm.drivePreparing ? fmSkeleton() : fmEmpty('This folder is empty · Pull down to refresh'));

    const crumbs = fm.drivePath.length
      ? `<button type="button" class="fm-crumb" data-fm="drive-home">JARVIS STORAGE</button>` +
        fm.drivePath.map((p, i) => `<span class="fm-sep">/</span><button type="button" class="fm-crumb" data-fm-drive-nav="${i}">${escapeHtml(p.name)}</button>`).join('')
      : `<span class="fm-crumb current">JARVIS STORAGE</span>`;

    const fMap = Drive._lastFolders || fm.driveFolders || {};
    const chipNames = ['Root', 'Projects', 'Models', 'Media', 'Tools', 'App Data', 'Documents', 'Downloads'];
    const driveChips = chipNames.map(n => {
      if (n === 'Root') {
        const active = !fm.drivePath.length;
        return `<button type="button" class="fm-chip ${active ? 'active' : ''}" data-fm="drive-home">Root</button>`;
      }
      const id = fMap[n];
      if (!id) return '';
      const active = fm.driveFolderId === id;
      return `<button type="button" class="fm-chip ${active ? 'active' : ''}" data-fm-drive-jump="${escapeHtml(id)}" data-fm-drive-jname="${escapeHtml(n)}">${escapeHtml(n)}</button>`;
    }).join('');

    // Minimal header: quick folders + "+ FOLDER" + "Storage" chooser button on one compact row.
    return `
      <div class="fm-drive-connected">
        <div class="fm-storage-head">
          <div class="fm-head-compact">
            ${fm.drivePath.length ? `<button type="button" class="fm-nav-btn fm-nav-back" data-fm-drive-up="1" aria-label="Back">‹</button>` : ''}
            <div class="fm-chips">${driveChips}</div>
            <button type="button" class="tool-btn fm-add-btn" data-fm="newfolder">+ FOLDER</button>
            <button type="button" class="fm-nav-btn fm-nav-root" data-fm-pick-root="1">Storage</button>
          </div>
          ${fmPanelHtml()}
        </div>
        <div class="fm-storage-scroll">
          <div class="fm-list" id="fmDriveList">${rows}</div>
        </div>
      </div>`;
  };

  const renderDrivePanel = () => {
    const connected = Drive.connected();
    if (!connected) {
      return `
        <div class="fm-perm-wrap">
          <div class="fm-link-hero">
            <div class="fm-link-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 7a2 2 0 0 1 2-2h4.2l1.8 2H19a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="currentColor" fill-opacity=".14"/><path d="M12 10.2a2.6 2.6 0 0 1 2.55 2.1 2 2 0 0 1-.25 3.98H9.8a2.2 2.2 0 0 1-.2-4.38A2.6 2.6 0 0 1 12 10.2Z"/></svg></div>
            <h3>LOGIN YOUR GOOGLE DRIVE</h3>
            <p>Connect Google Drive to use JARVIS cloud storage.</p>
            <button type="button" class="fm-link-btn" data-fm="drive-connect">SIGN IN WITH GOOGLE</button>
            <button type="button" class="fm-back-chooser" data-fm-pick-root="1">‹ Back to Storage</button>
          </div>
        </div>`;
    }
    const list = fm.showingDrive
      ? (fm.driveFiles.length ? fm.driveFiles.map(f => `
          <div class="fm-item" data-fm-drive="${escapeHtml(f.id)}" data-fm-drive-name="${escapeHtml(f.name)}" data-fm-dir="${f.dir ? 1 : 0}">
            <span class="fm-ico">${fileIcon(f.dir)}</span>
            <span class="fm-name"><b>${escapeHtml(f.name)}</b><span>${f.dir ? 'Drive folder' : formatBytes(f.size)}</span></span>
            <span class="fm-arrow">⇩</span>
          </div>`).join('') : fmEmpty('No files in JARVIS STORAGE on Drive yet.'))
      : '';
    return `
      <div class="fm-drive">
        <h4>GOOGLE DRIVE <span class="fm-badge ok">CONNECTED</span></h4>
        <div class="tool-note">Linked to your Google account. JARVIS keeps projects, models and app data in your Drive.</div>
        ${list}
      </div>`;
  };

  const renderMobile = () => {
    const nat = nativeStorage();
    if (nat) {
      let stateInfo = null;
      try { stateInfo = JSON.parse(nat.storageState()); } catch { stateInfo = null; }
      fm.mobileGranted = !!stateInfo?.allFiles;
      if (!fm.mobileGranted) {
        return `
          <div class="fm-perm-wrap">
            <div class="fm-link-hero">
              <div class="fm-link-icon" style="color:#7dffbf;background:rgba(70,200,140,.14)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 7a2 2 0 0 1 2-2h4.2l1.8 2H19a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="currentColor" fill-opacity=".14"/><rect x="9.25" y="10" width="5.5" height="6.8" rx="1.1"/></svg></div>
              <h3>MOBILE STORAGE</h3>
              <p>Allow file permission to browse your phone folders and files.</p>
              <button type="button" class="fm-link-btn" data-fm="mobile-permission">ALLOW PERMISSION</button>
              <button type="button" class="fm-back-chooser" data-fm-pick-root="1">‹ Back to Storage</button>
            </div>
          </div>`;
      }
      let data = null;
      try { data = JSON.parse(nat.listDir(fm.mobilePath || '')); } catch { data = null; }
      const rootDir = (stateInfo?.root || '/storage/emulated/0').replace(/\/+$/, '');
      if (!data || !data.ok) {
        return `
          <div class="fm-drive-connected">
            <div class="fm-storage-head">
              <div class="fm-storage-head-row">
                <button type="button" class="fm-nav-btn" data-fm-mobile-jump="${escapeHtml(rootDir)}">‹ Back</button>
                <div class="fm-storage-title-wrap">
                  <div class="fm-storage-title">STORAGE</div>
                  <div class="fm-storage-sub">MOBILE STORAGE</div>
                </div>
                <button type="button" class="fm-nav-btn fm-nav-root" data-fm-pick-root="1">Storage</button>
              </div>
            </div>
            <div class="fm-storage-scroll"><div class="fm-empty">${escapeHtml(data?.error || 'Could not open folder.')}</div></div>
          </div>`;
      }
      fm.mobilePath = (data.path || fm.mobilePath || rootDir).replace(/\/+$/, '') || '/';
      const quickPaths = [
        ['Internal', rootDir],
        ['Download', rootDir + '/Download'],
        ['Documents', rootDir + '/Documents'],
        ['DCIM', rootDir + '/DCIM'],
        ['Android', rootDir + '/Android'],
      ];
      const rows = (data.entries || []).filter(e => !e.name.startsWith('.')).map(e => renderFmRow(
        `data-fm-mobile="${escapeHtml(e.path)}" data-fm-dir="${e.dir ? 1 : 0}" data-fm-size="${e.size || 0}" data-fm-mime="${escapeHtml(e.mimeType || mimeForName(e.name))}" data-fm-name="${escapeHtml(e.name)}"`,
        e.dir,
        e.name,
        `${e.dir ? 'Folder' : formatBytes(e.size)}${e.mtime ? ' · ' + fmDate(e.mtime) : ''}`,
        e.dir ? '›' : '👁',
        `data-fm-menu="mobile" data-fm-path="${escapeHtml(e.path)}" data-fm-name="${escapeHtml(e.name)}" data-fm-dir="${e.dir ? 1 : 0}" data-fm-mime="${escapeHtml(e.mimeType || mimeForName(e.name))}" data-fm-size="${Number(e.size||0)}"`
      )).join('');
      const curPath = fm.mobilePath || data.path || '/';
      const canGoUp = curPath.replace(/\/+$/, '') !== rootDir && curPath.length > rootDir.length;
      const isAndroidRestricted = /\/Android\/(data|obb)\/?$/i.test(curPath);
      const emptyMsg = isAndroidRestricted
        ? 'Android 11+ OS restricts access to /Android/data and /Android/obb app folders.'
        : 'Empty folder · Pull down to refresh';
      const relParts = curPath.startsWith(rootDir) ? curPath.slice(rootDir.length).split('/').filter(Boolean) : [];
      const mobileCrumbs = relParts.length
        ? `<button type="button" class="fm-crumb" data-fm-mobile-jump="${escapeHtml(rootDir)}">MOBILE STORAGE</button>` +
          relParts.map((seg, i) => {
            const p = rootDir + '/' + relParts.slice(0, i + 1).join('/');
            return `<span class="fm-sep">/</span><button type="button" class="fm-crumb" data-fm-mobile-jump="${escapeHtml(p)}">${escapeHtml(seg)}</button>`;
          }).join('')
        : `<span class="fm-crumb current">MOBILE STORAGE</span>`;
      const mTotal = Number(stateInfo?.totalBytes || 0);
      const mFree = Number(stateInfo?.freeBytes || 0);
      const mUsed = Math.max(0, mTotal - mFree);
      const mPct = mTotal > 0 ? Math.min(100, Math.round((mUsed / mTotal) * 100)) : 0;
      const mobileSummary = mTotal > 0 ? `
        <div class="fm-summary">
          <div class="fm-summary-h"><span>INTERNAL STORAGE</span><span>${formatBytes(mUsed)} / ${formatBytes(mTotal)}</span></div>
          <div class="fm-summary-bar"><i style="width:${mPct}%"></i></div>
        </div>` : '';
      return `
        <div class="fm-drive-connected">
          <div class="fm-storage-head">
            <div class="fm-head-compact">
              ${canGoUp ? `<button type="button" class="fm-nav-btn fm-nav-back" data-fm-mobile-up="1" aria-label="Back">‹</button>` : ''}
              <div class="fm-chips">${quickPaths.map(([lbl, p]) => `<button type="button" class="fm-chip ${curPath === p ? 'active' : ''}" data-fm-mobile-jump="${escapeHtml(p)}">${lbl}</button>`).join('')}</div>
              <button type="button" class="fm-nav-btn fm-nav-root" data-fm-pick-root="1">Storage</button>
            </div>
          </div>
          <div class="fm-storage-scroll">
            <div class="fm-list">${rows || fmEmpty(emptyMsg)}</div>
          </div>
        </div>`;
    }
    // Browser fallback: a folder picker gives access without native APIs.
    return `
      <div class="fm-empty">
        <b style="color:var(--hi)">Mobile storage needs the Android app</b><br>
        In the browser, choose a folder below and its files will be listed here. Full phone browsing works in the APK.
      </div>
      <input id="fmFolderPick" class="fm-folder-pick" type="file" webkitdirectory multiple>
      <div class="tool-actions">
        <button type="button" class="tool-btn primary" data-fm="mobile-pick">CHOOSE A FOLDER</button>
        <button type="button" class="tool-btn" data-fm-pick-root="1">‹ STORAGE</button>
      </div>
      `;
  };

  const FM_ICONS = {
    open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 18v2h16v-2"/></svg>',
    rename: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 20h4l10-10-4-4L4 16v4Zm10-14 2-2 4 4-2 2"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    move: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M12 11v6m0 0 2-2m-2 2-2-2"/></svg>',
    details: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>',
    delete: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v6m4-6v6"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m6 6 12 12M18 6 6 18"/></svg>',
  };
  // Options open as a bottom action sheet — like a real mobile file manager.
  // Only actions that actually work for this item/source are shown.
  const fmMenuHtml = () => {
    const m = fm.menu;
    if (!m) return '';
    const actions = [
      ['open', m.dir ? 'OPEN' : 'VIEW', m.dir ? 'Enter this folder'
        : isArchiveName(m.name) ? 'Browse files inside this ZIP/APK'
          : isCodeName(m.name) ? 'Open in the code / text viewer' : 'Open in the file viewer'],
    ];
    if (!m.dir && m.source !== 'mobile') {
      actions.push(['download', 'Save to device', 'Download a copy']);
    }
    if (m.source !== 'mobile') {
      actions.push(['rename', 'Rename', 'Change the name']);
      if (!m.dir) actions.push(['copy', 'Make a copy', 'Duplicate in this folder']);
      actions.push(['move', 'Move to…', 'Choose a destination']);
    }
    actions.push(['details', 'Details', m.dir ? 'Folder information' : formatBytes(m.size || 0)]);
    if (m.source !== 'mobile') actions.push(['delete', 'Delete', 'Remove permanently']);
    actions.push(['close', 'Cancel', 'Close this menu']);
    const ic = fileIcon(m.dir, m.name);
    return `<div class="fm-sheet-backdrop" data-fm-act="close-menu"></div>
      <div class="fm-sheet" role="dialog" aria-label="File options">
        <div class="fm-sheet-grab"></div>
        <div class="fm-sheet-head">
          <span class="fm-ico ${ic.cls}">${ic.html}</span>
          <span class="fm-sheet-title"><b>${escapeHtml(m.name || 'Item')}</b><small>${m.dir ? 'Folder' : formatBytes(m.size || 0)} · ${escapeHtml(m.source || '')}</small></span>
          <button type="button" class="fm-sheet-x" data-fm-act="close-menu" aria-label="Close">✕</button>
        </div>
        <div class="fm-sheet-list">
          ${actions.map(([key, label, hint]) => `<button type="button" class="fm-sheet-row${key === 'delete' ? ' danger' : ''}" data-fm-act="${key}">
            <span class="fm-sheet-ico">${FM_ICONS[key]}</span>
            <span class="fm-sheet-label"><b>${label}</b><small>${escapeHtml(hint)}</small></span>
            <span class="fm-sheet-arrow">›</span>
          </button>`).join('')}
        </div>
      </div>`;
  };

  const archiveChildren = () => {
    const ar = fm.archive;
    if (!ar) return [];
    const prefix = ar.prefix || '';
    const map = new Map();
    for (const e of ar.entries) {
      if (!e.name.startsWith(prefix)) continue;
      const rest = e.name.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        const name = rest.slice(0, slash);
        if (name && !map.has(name)) map.set(name, { dir: true, name, path: prefix + name + '/' });
      } else if (!e.name.endsWith('/')) {
        map.set(rest, { dir: false, name: rest, entry: e });
      }
    }
    return [...map.values()].sort((a, b) => (a.dir === b.dir ? 0 : a.dir ? -1 : 1) || a.name.localeCompare(b.name));
  };

  const renderViewer = () => {
    const v = fm.viewer;
    const ar = fm.archive;
    if (!v && !ar) return '';
    // A file opened from an archive or storage must win over the archive listing.
    if (v) {
      let bodyHtml = '';
      if (v.kind === 'loading') {
        bodyHtml = `<div class="fm-viewer-card"><span class="fm-prepare-spin" aria-hidden="true"></span><b>Opening ${escapeHtml(v.name || 'file')}…</b><small>Loading content into viewer</small></div>`;
      } else if (v.kind === 'image') {
        bodyHtml = `<img class="fm-preview-img" src="${escapeHtml(v.imageUrl)}" alt="${escapeHtml(v.name)}">`;
      } else if (v.kind === 'audio') {
        bodyHtml = `<div class="fm-viewer-card"><div class="fm-ico aud" style="width:54px;height:54px;font-size:13px">AUDIO</div><b>${escapeHtml(v.name)}</b><audio class="fm-viewer-media" controls autoplay src="${escapeHtml(v.blobUrl)}"></audio></div>`;
      } else if (v.kind === 'video') {
        bodyHtml = `<video class="fm-viewer-media" controls playsinline src="${escapeHtml(v.blobUrl)}"></video>`;
      } else if (v.kind === 'pdf') {
        bodyHtml = `<iframe class="fm-viewer-pdf" src="${escapeHtml(v.blobUrl)}" title="${escapeHtml(v.name)}"></iframe>`;
      } else if (v.kind === 'binary') {
        bodyHtml = `<div class="fm-viewer-card">
          <b>${escapeHtml(v.name || 'Binary file')}</b>
          <small>${escapeHtml(v.note || 'Binary file preview')} ${v.size ? '· ' + formatBytes(v.size) : ''}</small>
          ${v.hex ? `<pre class="fm-viewer-hex">${escapeHtml(v.hex)}</pre>` : ''}
          ${v.bytes ? `<button type="button" class="tool-btn primary" data-fm="viewer-save">SAVE TO DEVICE</button>` : ''}
        </div>`;
      } else {
        const txt = String(v.text || '');
        bodyHtml = txt.length
          ? `<pre class="fm-preview">${escapeHtml(txt.slice(0, 200000))}${txt.length > 200000 ? '\n…' : ''}</pre>`
          : `<div class="fm-viewer-card"><b>Empty file</b><small>This file has 0 bytes.</small></div>`;
      }
      return `<div class="fm-viewer">
        <div class="fm-viewer-head">
          <button type="button" class="tool-btn" data-fm="viewer-back">‹ BACK</button>
          <b>${escapeHtml(v.name || 'File')}</b>
          ${v.bytes && v.kind !== 'binary' ? `<button type="button" class="tool-btn" data-fm="viewer-save">SAVE</button>` : ''}
          <button type="button" class="tool-btn" data-fm="viewer-close">✕</button>
        </div>
        ${v.kind !== 'loading' ? `<div class="fm-viewer-path">${escapeHtml(v.source || '')}${v.size ? ' · ' + formatBytes(v.size) : (v.kind === 'text' ? ' · ' + formatBytes((v.text || '').length) : '')}</div>` : ''}
        ${bodyHtml}
      </div>`;
    }
    if (ar) {
      const rows = archiveChildren().map(item => {
        const name = escapeHtml(item.name);
        const ic = fileIcon(item.dir, item.name);
        if (item.dir) {
          return `<div class="fm-item is-dir" data-fm-archive-dir="${escapeHtml(item.path)}"><span class="fm-ico ${ic.cls}">${ic.html}</span><span class="fm-name"><b>${name}</b><span>Folder</span></span><span class="fm-row-end"><span class="fm-row-chev" aria-hidden="true">›</span></span></div>`;
        }
        return `<div class="fm-item" data-fm-archive-file="${escapeHtml(item.entry.name)}"><span class="fm-ico ${ic.cls}">${ic.html}</span><span class="fm-name"><b>${name}</b><span>${formatBytes(item.entry.size || 0)}</span></span><span class="fm-row-end"><span class="fm-view-pill">VIEW</span></span></div>`;
      }).join('');
      const prefix = ar.prefix || '';
      return `<div class="fm-viewer">
        <div class="fm-viewer-head">
          <button type="button" class="tool-btn" data-fm="viewer-back">‹ BACK</button>
          <b>${escapeHtml(ar.name)}</b>
          <button type="button" class="tool-btn" data-fm="viewer-close">✕</button>
        </div>
        <div class="fm-viewer-path">${escapeHtml(ar.name)} / ${escapeHtml(prefix || '')}</div>
        <div class="fm-list">${rows || '<div class="fm-empty">Empty folder</div>'}</div>
      </div>`;
    }
    return '';
  };

  let _lastStorageViewKey = '';
  const renderStorage = () => {
    if (!isSheetActive('STORAGE')) return;
    // Rendering must be pure. Calling __jarvisVaultChanged here used to call
    // __jarvisRefreshStorage, which called renderStorage again — an infinite
    // recursion that froze JARVIS STORAGE. Vault writes notify through vault.js.
    if (!fm.root) { openStorage(); return; }
    const body = $('toolBody');
    if (!body) return;
    const viewKey = fm.viewer ? `v:${fm.viewer.name}:${fm.viewer.kind}`
      : fm.archive ? `a:${fm.archive.name}:${fm.archive.prefix || ''}`
      : fm.root === 'jarvis' ? `j:${fm.driveFolderId || 'root'}`
      : `m:${fm.mobilePath || 'root'}`;
    const viewChanged = viewKey !== _lastStorageViewKey;
    _lastStorageViewKey = viewKey;
    if (fm.viewer || fm.archive) {
      body.classList.remove('is-storage-list');
      body.innerHTML = renderViewer() + fmMenuHtml();
      if (viewChanged) body.scrollTop = 0;
      return;
    }
    body.innerHTML = (fm.root === 'jarvis' ? renderJarvisFiles() : renderMobile()) + fmMenuHtml();
    body.classList.toggle('is-storage-list', !!body.querySelector('.fm-drive-connected'));
    if (viewChanged) {
      const sc = body.querySelector('.fm-storage-scroll') || body;
      sc.scrollTop = 0;
      body.scrollTop = 0;
    }
  };

  const loadDriveFolder = async (folderId, forceRefresh = true) => {
    // Request token prevents an older slow network call from overwriting the
    // folder the user navigated to (or went Back to).
    const token = (fm._driveReq || 0) + 1;
    fm._driveReq = token;
    const resolvedId = folderId || fm.driveRootId || null;
    const targetKey = resolvedId || '__ROOT__';
    const curKey = fm.driveFolderId || (fm.drivePath.length === 0 ? (fm.driveRootId || '__ROOT__') : '');
    const sameFolder = targetKey === curKey;
    fm.driveFolderId = resolvedId;
    fm.driveLoading = true;
    fm.menu = null;
    if (!sameFolder) resetViewerState();

    // Instant cache-first paint: when navigating Back or revisiting a folder,
    // display cached files immediately instead of flashing the old folder or
    // wiping to a skeleton first.
    let hadCached = false;
    try {
      const cached = await Drive.list(folderId || null, { force: false }).catch(() => null);
      if (token !== fm._driveReq) return;
      if (cached && Array.isArray(cached)) {
        fm.driveFiles = cached;
        fm.driveLoading = false;
        hadCached = true;
      } else if (!sameFolder) {
        fm.driveFiles = [];
      }
    } catch {
      if (!sameFolder) fm.driveFiles = [];
    }
    renderStorage();
    try {
      if (!folderId) {
        const st = await Drive.ensureStructure();
        if (token !== fm._driveReq) return;
        fm.driveRootId = st.root;
        fm.driveFolders = st.folders;
        folderId = st.root;
        fm.driveFolderId = st.root;
        fm.drivePath = [];
      }
      const list = await Drive.list(folderId, { force: !!forceRefresh });
      if (token !== fm._driveReq) return;
      fm.driveFolderId = folderId;
      fm.driveFiles = Array.isArray(list) ? list : [];
      saveFmLast();
      if (!fm.driveQuota) {
        Drive.info().then(info => {
          fm.driveQuota = info?.storageQuota || null;
          fm.driveUser = info?.user || null;
          if (fm.root === 'jarvis' && token === fm._driveReq && isSheetActive('STORAGE')) renderStorage();
        }).catch(() => {});
      }
    } catch (err) {
      if (token !== fm._driveReq) return;
      if (!hadCached) toast(err.message || 'Could not load Drive.');
      if (!Array.isArray(fm.driveFiles)) fm.driveFiles = [];
    } finally {
      if (token === fm._driveReq) { fm.driveLoading = false; renderStorage(); }
    }
  };

  const openStorage = async (root, preservePath = false) => {
    if (root === 'jarvis' && !preservePath && !Drive.connected() && Drive.configured()) {
      try { await Drive.trySilentConnect(); } catch {}
    }
    if (!root) {
      fm.preview = null; fm.viewer = null; fm.archive = null;
      fm.root = '';
      fm.path = '/';
      fm.mobilePath = '';
      openTool('STORAGE', `<div class="fm-root">
        <div class="fm-root-box">
          <div class="fm-root-box-head">WHERE SHOULD JARVIS STORE YOUR TOOLS?</div>
          <div class="fm-root-list">
          <button type="button" class="fm-root-card" data-fm-pick="mobile">
            <span class="fm-root-ico mobile"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 7a2 2 0 0 1 2-2h4.2l1.8 2H19a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="currentColor" fill-opacity=".14"/><rect x="9.25" y="10" width="5.5" height="6.8" rx="1.1"/><path d="M11.3 15.1h1.4"/></svg></span>
            <span class="fm-root-meta"><b>Mobile Storage</b><small>Device files &amp; folders</small></span>
            <span class="fm-root-arr">›</span>
          </button>
          <button type="button" class="fm-root-card" data-fm-pick="jarvis">
            <span class="fm-root-ico drive"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 7a2 2 0 0 1 2-2h4.2l1.8 2H19a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="currentColor" fill-opacity=".14"/><path d="M12 10.2a2.6 2.6 0 0 1 2.55 2.1 2 2 0 0 1-.25 3.98H9.8a2.2 2.2 0 0 1-.2-4.38A2.6 2.6 0 0 1 12 10.2Z"/></svg></span>
            <span class="fm-root-meta"><b>JARVIS Storage</b><small>Google Drive cloud</small></span>
            <span class="fm-root-arr">›</span>
          </button>
          </div>
        </div>
      </div>`);
      return;
    }
    openTool('STORAGE', '');
    fm.root = root;
    fm.preview = null; fm.viewer = null; fm.archive = null;
    fm.showingDrive = false;
    fm.menu = null;
    if (root === 'jarvis') {
      if (!preservePath) {
        // Fresh open should start at JARVIS STORAGE root (predictable, no stale folder).
        fm.drivePath = [];
        fm.driveFolderId = null;
      }
      fm.driveFiles = fm.driveFiles || [];
    } else {
      fm.path = '/';
    }
    const nat = nativeStorage();
    fm.mobileIsNative = !!nat;
    if (nat) {
      try { fm.mobileGranted = !!JSON.parse(nat.storageState()).allFiles; } catch { fm.mobileGranted = false; }
    }
    renderStorage();
    if (root === 'jarvis' && Drive.connected() && !fm.drivePreparing) {
      loadDriveFolder(fm.driveFolderId || null, true);
    }
  };

  window.__jarvisOpenStorage = openStorage;
  $('btnTopStorage')?.addEventListener('click', () => openStorage());

  $('driveJsonPick')?.addEventListener('change', async (e) => {
    const file = e.target?.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      const imp = Drive.importClientJson(txt);
      if (!imp.ok) { toast(imp.error); return; }
      if ($('driveClientId')) $('driveClientId').value = imp.clientId;
      if ($('driveClientSecret')) $('driveClientSecret').value = Drive.clientSecret();
      if ($('driveJsonStatus')) $('driveJsonStatus').textContent = `Loaded ${file.name}${imp.projectId ? ' · ' + imp.projectId : ''}`;
      try { if (Auth.currentUser()) Auth.saveUserData({ driveClientId: imp.clientId }); } catch {}
      toast('Google Drive JSON loaded! Tap Open Browser.');
    } catch {
      toast('Could not read selected JSON file.');
    }
    e.target.value = '';
  });

  // Drive connect panel buttons (outside toolBody)
  $('driveConnect')?.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-fm]')?.dataset.fm;
    if (!act) { if (e.target.id === 'driveConnect') $('driveConnect').hidden = true; return; }
    if (act === 'drive-cancel') { $('driveConnect').hidden = true; return; }
    if (act === 'drive-load-json') { $('driveJsonPick')?.click(); return; }
    if (act === 'drive-save-id') {
      const val = ($('driveClientId')?.value || '').trim();
      const sec = ($('driveClientSecret')?.value || '').trim();
      const r = Drive.setClientId(val, sec);
      if (!r.ok) { toast(r.error); return; }
      if (sec) Drive.setRedirectMode('loopback');
      toast('Credentials saved! Now tap Open Browser.');
      const adv = $('driveAdv'); if (adv) adv.open = false;
      try { if (Auth.currentUser()) Auth.saveUserData({ driveClientId: val }); } catch {}
      renderStorage();
      return;
    }
    if (act === 'drive-connect') {
      if (!Drive.configured() && window.JARVIS_DRIVE_CLIENT_ID) Drive.setClientId(window.JARVIS_DRIVE_CLIENT_ID);
      if (!Drive.configured()) {
        const scanned = Drive.scanDownloadClientJson?.();
        if (scanned?.ok && $('driveJsonStatus')) $('driveJsonStatus').textContent = `Auto-loaded ${scanned.fileName}`;
      }
      if (!Drive.configured()) {
        const adv = $('driveAdv'); if (adv) adv.open = true;
        toast('Import client_secret.json or save your Google Client ID first.');
        return;
      }
      try {
        localStorage.setItem('jarvis_open_storage_after_auth', String(Date.now()));
        $('driveConnect').hidden = true;
        openStorage('jarvis', true);
        if (Drive.connected()) {
          try { localStorage.removeItem('jarvis_open_storage_after_auth'); } catch {}
          fmSetPanel('preparing', 'OPENING STORAGE', 'Loading your Drive folders…');
          await prepareDriveStorage('Loading JARVIS storage…');
          await loadDriveFolder(null, true);
          return;
        }
        fmSetPanel('signing', 'SIGNING IN WITH GOOGLE', 'Opening secure Google sign-in. Return here after login to connect storage.');
        const r = await Drive.connect();
        if (r && (r.already || Drive.connected())) {
          try { localStorage.removeItem('jarvis_open_storage_after_auth'); } catch {}
          fmSetPanel('preparing', 'OPENING STORAGE', 'Loading your Drive folders…');
          await prepareDriveStorage('Loading JARVIS storage…');
          await loadDriveFolder(null, true);
        }
      } catch (err) {
        try { localStorage.removeItem('jarvis_open_storage_after_auth'); } catch {}
        fmSetPanel('failed', 'SIGN IN FAILED', err?.message || 'Could not open Google sign-in.');
      }
      return;
    }
  });

  let _panelShownAt = 0;
  let _panelWatchdog = 0;

  // All sign-in / folder-create UI is a floating panel inside the JARVIS
  // STORAGE head box. It is never a global overlay that blocks the whole app.
  function fmSetPanel(kind, title, text) {
    clearTimeout(_panelWatchdog);
    fm.drivePanel = kind || '';
    fm.drivePanelTitle = title || '';
    fm.drivePanelText = text || '';
    if (kind === 'preparing') fm.drivePreparing = true;
    else if (kind === 'signing' || !kind) fm.drivePreparing = false;
    if (kind === 'signing') {
      _panelShownAt = Date.now();
      // Hard watchdog: never leave a sign-in panel waiting forever.
      _panelWatchdog = setTimeout(() => {
        if (fm.drivePanel === 'signing' && !Drive.connected()) {
          fmSetPanel('failed', 'SIGN IN FAILED', 'Google sign-in was not completed. Try connecting again.');
          toast('Google sign-in was not completed.');
        }
      }, 30000);
    } else {
      _panelShownAt = 0;
    }
    if (fm.root === 'jarvis' && isSheetActive('STORAGE')) renderStorage();
  }

  function fmClearPanel() {
    clearTimeout(_panelWatchdog);
    _panelShownAt = 0;
    fm.drivePanel = '';
    fm.drivePanelTitle = '';
    fm.drivePanelText = '';
    fm.drivePreparing = false;
    if (fm.root === 'jarvis' && isSheetActive('STORAGE')) renderStorage();
  }

  function cancelDrivePanel(showMsg) {
    if (!fm.drivePanel) return;
    const was = fm.drivePanel;
    try { localStorage.removeItem('jarvis_open_storage_after_auth'); } catch {}
    fmClearPanel();
    if (showMsg && was === 'signing') toast('Google sign-in was not completed.');
  }

  // Backwards-compatible wrappers — they no longer touch a global overlay.
  const showStorageLoader = (title, sub) => fmSetPanel('signing', title, sub);
  const hideStorageLoader = () => fmClearPanel();

  const checkStalePanel = () => {
    if (fm.drivePanel !== 'signing' || !_panelShownAt) return;
    if (Drive.connected() || fm.drivePreparing) return;
    if (Date.now() - _panelShownAt < 1200) return;
    setTimeout(() => {
      if (fm.drivePanel === 'signing' && !Drive.connected() && !fm.drivePreparing) {
        fmSetPanel('failed', 'SIGN IN FAILED', 'Google sign-in was cancelled or not completed. Sign in again to connect storage.');
        toast('Google sign-in was not completed.');
      }
    }, 1800);
  };
  window.addEventListener('focus', checkStalePanel);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkStalePanel();
  });

  async function prepareDriveStorage(message) {
    // Folder creation runs strictly inside JARVIS STORAGE as a floating panel.
    // Already-created folders are reused, so reopening storage stays fast.
    fmSetPanel('preparing', 'OPENING STORAGE', message || 'Loading JARVIS folders…');
    // Give the browser one frame to paint the panel before the Drive calls.
    await new Promise(r => setTimeout(r, 90));
    try {
      const st = await Drive.ensureStructure({
        force: false,
        onProgress: ({ done, total, name }) => {
          const d = Number(done || 0);
          const tCount = Number(total || 0);
          fmSetPanel('preparing', 'OPENING STORAGE', `Preparing Drive folders (${d}/${tCount}): ${name || ''}`);
        }
      });
      fm.driveRootId = st.root;
      fm.driveFolders = st.folders;
      fmSetPanel('preparing', 'JARVIS STORAGE READY', 'Drive folders created. Opening storage…');
      await new Promise(r => setTimeout(r, 320));
    } finally {
      // Folder creation finishes in Drive even if the user left JARVIS STORAGE.
      fmClearPanel();
    }
  }

  // Listen for APK deep-link OAuth completion (MainActivity.onNewIntent)
  Drive.onOAuthEvent(async (res) => {
    if (res.reconnecting) {
      if (isSheetActive('STORAGE')) fmSetPanel('signing', 'RECONNECTING TO STORAGE', 'Renewing Google Drive session…');
      return;
    }
    if (!res.ok) {
      const expired = !!(res.needsReconnect || res.expired);
      const msg = expired
        ? 'Google Drive session expired. Tap RECONNECT to refresh.'
        : ('Google Drive login error: ' + (res.error || 'cancelled'));
      if (isSheetActive('STORAGE')) {
        fmSetPanel(expired ? 'reconnect' : 'failed', expired ? 'SESSION EXPIRED' : 'SIGN IN FAILED', msg);
      }
      if (!expired) toast(msg);
      return;
    }
    toast('Google Drive connected.');
    let oauthOrigin = '';
    try { oauthOrigin = localStorage.getItem('jarvis_oauth_origin') || ''; localStorage.removeItem('jarvis_oauth_origin'); } catch {}
    try { localStorage.removeItem('jarvis_open_storage_after_auth'); } catch {}
    const fromTools = isSheetActive('TOOLS') || (oauthOrigin === 'tools' && !isSheetActive('STORAGE'));
    fm.drivePath = [];
    fm.driveFolderId = null;
    fm.driveFiles = [];
    fm.driveLoading = false;
    if (fromTools) {
      // Keep TOOLS open; adopt existing Drive tools & prepare Drive folders quietly.
      if (isSheetActive('TOOLS')) renderToolsPanel();
      try {
        await Drive.ensureStructure({ force: false });
        await ToolServer.adoptFromDrive();
        await ToolServer.verifyInstalled();
      } catch {}
      if (isSheetActive('TOOLS')) renderToolsPanel();
      return;
    }
    fm.drivePreparing = true;
    openStorage('jarvis', true);
    fmSetPanel('preparing', 'CREATING STORAGE FOLDERS', 'Opening JARVIS storage…');
    try {
      await prepareDriveStorage('Creating JARVIS folders & App Data in Google Drive…');
      if (isSheetActive('STORAGE') && fm.root === 'jarvis') await loadDriveFolder(null, true);
    } catch (e) {
      fmSetPanel('failed', 'STORAGE SETUP FAILED', e?.message || 'Could not prepare Drive storage.');
    }
  });

  // After returning from Google OAuth redirect (Web). A stale flag from a
  // previous session is ignored so a fresh app open always lands on Home.
  const oauthReturn = Drive.consumedReturn();
  const authFlagRaw = localStorage.getItem('jarvis_open_storage_after_auth');
  localStorage.removeItem('jarvis_open_storage_after_auth');
  const authOriginWeb = localStorage.getItem('jarvis_oauth_origin') || '';
  localStorage.removeItem('jarvis_oauth_origin');
  const authFlagAt = authFlagRaw === '1' ? Date.now() : Number(authFlagRaw || 0);
  const authFlagFresh = !!authFlagAt && (Date.now() - authFlagAt < 5 * 60 * 1000);
  if (oauthReturn || authFlagFresh) {
    if (Drive.connected()) {
      toast('Google Drive connected.');
      fm.drivePath = [];
      fm.driveFolderId = null;
      fm.driveFiles = [];
      fm.driveLoading = false;
      if (authOriginWeb === 'tools') {
        renderToolsPanel();
        Drive.ensureStructure({ force: false }).then(() => ToolServer.adoptFromDrive()).then(() => {
          if (isSheetActive('TOOLS')) renderToolsPanel();
        }).catch(() => {});
      } else {
        fm.drivePreparing = true;
        openStorage('jarvis', true);
        fmSetPanel('preparing', 'CREATING STORAGE FOLDERS', 'Opening JARVIS storage…');
        prepareDriveStorage('Creating JARVIS folders & App Data in Google Drive…').then(() => {
          if (isSheetActive('STORAGE') && fm.root === 'jarvis') return loadDriveFolder(null, true);
        }).catch(() => {});
      }
    } else if (oauthReturn && Drive.configured()) {
      // Came back from OAuth page but token/return handling may still be in flight.
      fm.drivePreparing = true;
      openStorage('jarvis', true);
      fmSetPanel('signing', 'COMPLETING SIGN IN', 'Checking Google Drive sign-in result…');
      setTimeout(async () => {
        if (Drive.connected()) {
          fmSetPanel('preparing', 'CREATING STORAGE FOLDERS', 'Opening JARVIS storage…');
          try {
            await prepareDriveStorage('Creating JARVIS folders & App Data in Google Drive…');
            if (isSheetActive('STORAGE') && fm.root === 'jarvis') await loadDriveFolder(null, true);
          } catch (e) {
            fmSetPanel('failed', 'STORAGE SETUP FAILED', e?.message || 'Could not prepare Drive storage.');
          }
          return;
        }
        if (fm.drivePanel === 'signing' && !fm.drivePreparing) {
          fmSetPanel('failed', 'SIGN IN FAILED', 'Google sign-in was cancelled or not completed. Sign in again to connect storage.');
          toast('Google sign-in was not completed.');
        }
      }, 2200);
    } else if (authFlagFresh) {
      // Abandoned sign-in with no return params: report it, but stay on Home.
      toast('Google sign-in was not completed.');
    }
    // No real return and no fresh flag: stay on Home (cold start).
  }

  // Used after a cloud restore to show the restored project files at once.
  window.__jarvisRefreshStorage = () => {
    if (isSheetActive('STORAGE') && fm.root === 'jarvis') renderStorage();
  };

  // When the user returns from Android's "All files access" screen, refresh
  // the mobile storage view automatically.
  const recheckMobileAccess = () => {
    if (!isSheetActive('STORAGE') || fm.root !== 'mobile') return;
    const nat = nativeStorage();
    if (!nat) return;
    let granted = false;
    try { granted = !!JSON.parse(nat.storageState()).allFiles; } catch { granted = false; }
    if (granted !== fm.mobileGranted) {
      fm.mobileGranted = granted;
      if (granted) fm.mobilePath = '';
      renderStorage();
    }
  };
  window.addEventListener('focus', recheckMobileAccess);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') recheckMobileAccess();
  });

  // Pull-to-refresh inside Storage and Tools screens (no manual Refresh button needed)
  (() => {
    const bodyEl = $('toolBody');
    if (!bodyEl) return;
    let startY = 0;
    let pulling = false;
    let bar = null;
    let lastRefresh = 0;
    const scrollTarget = () => bodyEl.querySelector('.fm-storage-scroll') || bodyEl;
    bodyEl.addEventListener('touchstart', (e) => {
      const sc = scrollTarget();
      pulling = sc.scrollTop <= 1 && e.touches?.length === 1
        && !fm.viewer && !fm.preview && !fm.archive && !fm.menu && $('fmDialog')?.hidden !== false;
      if (pulling) startY = e.touches[0].clientY;
    }, { passive: true });
    bodyEl.addEventListener('touchmove', (e) => {
      if (!pulling || !e.touches?.length) return;
      const sc = scrollTarget();
      const dy = e.touches[0].clientY - startY;
      if (dy > 100 && sc.scrollTop <= 1) {
        if (!bar) {
          bar = document.createElement('div');
          bar.className = 'ptr-bar show';
          sc.prepend(bar);
        }
        bar.textContent = dy > 150 ? 'Release to refresh' : 'Pull further to refresh…';
      }
    }, { passive: true });
    bodyEl.addEventListener('touchend', async (e) => {
      if (!pulling) return;
      const endY = e.changedTouches?.[0]?.clientY || startY;
      const dy = endY - startY;
      const sc = scrollTarget();
      pulling = false;
      if (bar) { try { bar.remove(); } catch {} bar = null; }
      if (dy > 150 && sc.scrollTop <= 1 && !toolSheet?.hidden && Date.now() - lastRefresh > 2500) {
        lastRefresh = Date.now();
        if (isSheetActive('STORAGE')) {
          if (fm.root === 'jarvis' && Drive.connected()) await loadDriveFolder(fm.driveFolderId || null, true);
          else renderStorage();
          toast('Refreshed');
        } else if (isSheetActive('TOOLS')) {
          await ToolServer.syncRegistry();
          await ToolServer.verifyInstalled().catch(() => {});
          if (isSheetActive('TOOLS')) renderToolsPanel();
          toast('Synced tools');
        }
      }
    }, { passive: true });
  })();

  let _fmPressTimer = 0;
  const _fmClearPress = () => { clearTimeout(_fmPressTimer); _fmPressTimer = 0; };
  $('toolBody')?.addEventListener('pointerdown', (e) => {
    const item = e.target.closest('[data-fm-drive],[data-fm-mobile],[data-fm-open]');
    if (!item || e.target.closest('[data-fm-menu]')) return;
    _fmClearPress();
    _fmPressTimer = setTimeout(() => {
      const name = item.dataset.fmDriveName || item.dataset.fmName || item.dataset.fmOpen?.split('/').pop() || 'Item';
      fm.menu = {
        source: item.dataset.fmDrive ? 'drive' : (item.dataset.fmMobile ? 'mobile' : 'jarvis'),
        id: item.dataset.fmDrive || item.dataset.fmMobile || item.dataset.fmOpen || '',
        path: item.dataset.fmMobile || item.dataset.fmOpen || item.dataset.fmDrive || '',
        name,
        dir: item.dataset.fmDir === '1',
        mime: item.dataset.fmMime || '',
        size: Number(item.dataset.fmSize || 0),
      };
      renderStorage();
    }, 420);
  }, { passive: true });
  ['pointerup','pointercancel','pointermove','scroll'].forEach(ev => $('toolBody')?.addEventListener(ev, _fmClearPress, { passive: true }));

  // Universal dedicated viewer helper for Drive, Mobile Storage, and Archive entries.
  const openBytesInViewer = (name, bytes, source, mime = '') => {
    clearViewerResources();
    const resolvedMime = mime || mimeForName(name);
    if (isArchiveName(name)) {
      fm.archive = { name, source, buf: bytes.buffer, entries: parseZipEntries(bytes.buffer), prefix: '' };
      fm.viewer = null;
      return;
    }
    if (isImageName(name, resolvedMime)) {
      const type = /svg/i.test(name) ? 'image/svg+xml' : resolvedMime;
      fm.viewer = { kind: 'image', source, name, size: bytes.byteLength, bytes, imageUrl: URL.createObjectURL(new Blob([bytes], { type })) };
      return;
    }
    if (isAudioName(name, resolvedMime)) {
      fm.viewer = { kind: 'audio', source, name, size: bytes.byteLength, bytes, blobUrl: URL.createObjectURL(new Blob([bytes], { type: resolvedMime })) };
      return;
    }
    if (isVideoName(name, resolvedMime)) {
      fm.viewer = { kind: 'video', source, name, size: bytes.byteLength, bytes, blobUrl: URL.createObjectURL(new Blob([bytes], { type: resolvedMime })) };
      return;
    }
    if (isPdfName(name, resolvedMime)) {
      fm.viewer = { kind: 'pdf', source, name, size: bytes.byteLength, bytes, blobUrl: URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })) };
      return;
    }
    if (isCodeName(name) || (!looksBinaryBytes(bytes) && bytes.byteLength <= 1.5 * 1024 * 1024)) {
      fm.viewer = { kind: 'text', source, name, size: bytes.byteLength, bytes, text: new TextDecoder().decode(bytes) };
      return;
    }
    fm.viewer = {
      kind: 'binary',
      source,
      name,
      size: bytes.byteLength,
      bytes,
      hex: hexPreview(bytes, 256),
      note: 'Binary / compiled file inspector',
    };
  };

  // Open a Drive file in its own full-screen VIEW screen. Archives (ZIP/APK)
  // open as a browsable folder list; text/code, images, audio, video, PDF, and
  // binary files all open cleanly in the dedicated full-screen viewer.
  const openPreviewForDrive = async (id, name, mime = '', size = 0) => {
    fm.menu = null;
    clearViewerResources();
    const reqId = (fm._viewReq = (fm._viewReq || 0) + 1);
    fm.viewer = { kind: 'loading', source: 'Google Drive', name, size };
    renderStorage();
    try {
      const lower = String(name || '').toLowerCase();
      const numSize = Number(size) || 0;
      if (!isArchiveName(lower) && !isImageName(lower, mime) && !isAudioName(lower, mime) && !isVideoName(lower, mime) && !isPdfName(lower, mime) && isCodeName(lower) && numSize <= 2 * 1024 * 1024) {
        const text = await Drive.download(id);
        if (reqId !== fm._viewReq || !isSheetActive('STORAGE')) return;
        fm.viewer = { kind: 'text', source: 'Google Drive', name, size: text.length, text: String(text || '') };
        renderStorage();
        return;
      }
      if (numSize > 32 * 1024 * 1024) {
        fm.viewer = { kind: 'binary', source: 'Google Drive', name, size: numSize, note: 'File is larger than 32 MB viewer limit. Use ⋯ → Save to device.' };
        renderStorage();
        return;
      }
      const bytes = await Drive.downloadBytes(id);
      if (reqId !== fm._viewReq || !isSheetActive('STORAGE')) return;
      openBytesInViewer(name, bytes, 'Google Drive', mime);
      renderStorage();
    } catch (err) {
      if (reqId !== fm._viewReq) return;
      fm.viewer = null;
      renderStorage();
      toast(err?.message || 'Could not open file.');
    }
  };

  const openPreviewForMobile = async (path, name, mime = '', size = 0) => {
    fm.menu = null;
    const nat = nativeStorage();
    if (!nat) { toast('Mobile viewer needs the Android APK.'); return; }
    clearViewerResources();
    const reqId = (fm._viewReq = (fm._viewReq || 0) + 1);
    fm.viewer = { kind: 'loading', source: path, name, size };
    renderStorage();
    try {
      const numSize = Number(size) || 0;
      if (!isArchiveName(name) && isCodeName(name) && numSize <= 1.5 * 1024 * 1024) {
        const res = JSON.parse(nat.readTextFile(path));
        if (reqId !== fm._viewReq || !isSheetActive('STORAGE')) return;
        if (res.ok) {
          fm.viewer = { kind: 'text', source: path, name, size: numSize || res.text.length, text: res.text };
          renderStorage();
          return;
        }
      }
      if (numSize > 32 * 1024 * 1024) {
        fm.viewer = { kind: 'binary', source: path, name, size: numSize, note: 'File exceeds 32 MB in-app viewer limit.' };
        renderStorage();
        return;
      }
      const res = JSON.parse(nat.readFileBase64(path));
      if (reqId !== fm._viewReq || !isSheetActive('STORAGE')) return;
      if (!res.ok) {
        fm.viewer = { kind: 'binary', source: path, name, size: numSize, note: res.error || 'Could not read file.' };
        renderStorage();
        return;
      }
      const bytes = base64ToUint8(res.base64);
      openBytesInViewer(name, bytes, path, mime);
      renderStorage();
    } catch (err) {
      if (reqId !== fm._viewReq) return;
      fm.viewer = null;
      renderStorage();
      toast(err?.message || 'Could not open file.');
    }
  };

  $('toolBody')?.addEventListener('click', async (e) => {
    const t = e.target;
    // The ⋯ button lives inside a file row. Handle it before row navigation so
    // tapping the options button never opens the folder/file by mistake.
    const menuBtn = t.closest('[data-fm-menu]');
    if (menuBtn) {
      fm.menu = {
        source: menuBtn.dataset.fmMenu,
        id: menuBtn.dataset.fmId || '',
        path: menuBtn.dataset.fmPath || menuBtn.dataset.fmId || '',
        name: menuBtn.dataset.fmName || '',
        dir: menuBtn.dataset.fmDir === '1',
        mime: menuBtn.dataset.fmMime || '',
        size: Number(menuBtn.dataset.fmSize || 0),
      };
      renderStorage();
      return;
    }
    if (t.closest('[data-fm-pick-root]')) { cancelDrivePanel(false); openStorage(); return; }
    const pick = t.closest('[data-fm-pick]');
    if (pick) {
      const chosen = pick.dataset.fmPick;
      try { localStorage.setItem('jarvis_storage_mode', chosen); } catch {}
      cancelDrivePanel(false);
      if (chosen === 'jarvis' && !Drive.connected()) {
        openStorage('jarvis', true);
        try { localStorage.setItem('jarvis_oauth_origin', 'storage'); localStorage.setItem('jarvis_open_storage_after_auth', String(Date.now())); } catch {}
        fmSetPanel('signing', 'CONNECT JARVIS STORAGE', 'Google sign-in is required before opening the tool store.');
        $('driveConnect')?.querySelector('[data-fm="drive-connect"]')?.click();
        return;
      }
      openStorage(chosen, true);
      return;
    }
    const rootBtn = t.closest('[data-fm-root]');
    if (rootBtn) { cancelDrivePanel(false); fm.root = rootBtn.dataset.fmRoot; fm.preview = null; fm.viewer = null; fm.archive = null; renderStorage(); return; }

    const crumb = t.closest('[data-fm-crumb]');
    if (crumb) { fm.path = crumb.dataset.fmCrumb; fm.preview = null; fm.viewer = null; fm.archive = null; renderStorage(); return; }

    if (t.closest('[data-fm-mobile-up]')) {
      const base = (fm.mobilePath || '').replace(/\/+$/, '');
      let rootDir = '/storage/emulated/0';
      try { rootDir = (JSON.parse(nativeStorage().storageState()).root || rootDir).replace(/\/+$/, ''); } catch {}
      if (!base || base === rootDir || base.length <= rootDir.length) {
        fm.mobilePath = rootDir;
        renderStorage();
        return;
      }
      const cut = base.lastIndexOf('/');
      fm.mobilePath = cut >= rootDir.length ? base.slice(0, cut) : rootDir;
      fm.preview = null; fm.viewer = null; fm.archive = null;
      renderStorage();
      return;
    }

    if (t.closest('[data-fm-drive-up]')) {
      if (fm.drivePath && fm.drivePath.length > 0) {
        fm.drivePath = fm.drivePath.slice(0, -1);
        const parent = fm.drivePath.length ? fm.drivePath[fm.drivePath.length - 1].id : (fm.driveRootId || null);
        loadDriveFolder(parent);
      }
      return;
    }

    const mobileJump = t.closest('[data-fm-mobile-jump]');
    if (mobileJump) {
      fm.mobilePath = (mobileJump.dataset.fmMobileJump || '').replace(/\/+$/, '');
      fm.preview = null; fm.viewer = null; fm.archive = null;
      renderStorage();
      const bodyEl = $('toolBody');
      if (bodyEl) bodyEl.scrollTop = 0;
      return;
    }

    const driveJump = t.closest('[data-fm-drive-jump]');
    if (driveJump) {
      const id = driveJump.dataset.fmDriveJump;
      const name = driveJump.dataset.fmDriveJname || 'Folder';
      if (id) {
        fm.drivePath = [{ id, name }];
        fm.preview = null; fm.viewer = null; fm.archive = null;
        loadDriveFolder(id);
      }
      return;
    }

    const mobileItem = t.closest('[data-fm-mobile]');
    if (mobileItem) {
      const path = mobileItem.dataset.fmMobile;
      const isDir = mobileItem.dataset.fmDir === '1';
      const size = Number(mobileItem.dataset.fmSize || 0);
      const name = mobileItem.dataset.fmName || path.split('/').pop();
      const mime = mobileItem.dataset.fmMime || mimeForName(name);
      if (isDir) { fm.mobilePath = path; resetViewerState(); fm.menu = null; saveFmLast(); renderStorage(); return; }
      await openPreviewForMobile(path, name, mime, size);
      return;
    }

    const jarvisItem = t.closest('[data-fm-open]');
    if (jarvisItem) {
      const path = jarvisItem.dataset.fmOpen;
      const isDir = jarvisItem.dataset.fmDir === '1';
      const name = jarvisItem.dataset.fmName || path.split('/').pop();
      if (isDir) { fm.path = path; resetViewerState(); fm.menu = null; saveFmLast(); renderStorage(); return; }
      if (isArchiveName(name)) { toast('Open archives from Google Drive or Mobile Storage.'); return; }
      const file = Vault.read(path);
      if (!file) { toast('File not found.'); return; }
      clearViewerResources();
      fm.viewer = { kind: 'text', source: 'JARVIS Vault', name, size: String(file.text || '').length, text: file.text };
      renderStorage();
      return;
    }

    if (t.closest('[data-fm-drive-root]')) {
      if (Drive.connected()) { fm.drivePath = []; loadDriveFolder(fm.driveRootId || null); }
      return;
    }
    const driveNav = t.closest('[data-fm-drive-nav]');
    if (driveNav) {
      const idx = Number(driveNav.dataset.fmDriveNav);
      const target = fm.drivePath[idx];
      if (target) { fm.drivePath = fm.drivePath.slice(0, idx + 1); loadDriveFolder(target.id); }
      return;
    }
    const archiveDir = t.closest('[data-fm-archive-dir]');
    if (archiveDir && fm.archive) {
      fm.archive.prefix = archiveDir.dataset.fmArchiveDir;
      clearViewerResources();
      fm.viewer = null;
      renderStorage();
      return;
    }
    const archiveFile = t.closest('[data-fm-archive-file]');
    if (archiveFile && fm.archive) {
      const full = archiveFile.dataset.fmArchiveFile;
      const entry = fm.archive.entries.find(x => x.name === full);
      if (!entry) { toast('File not found in archive.'); return; }
      try {
        const bytes = await readZipEntry(fm.archive.buf, entry);
        const name = full.split('/').pop() || 'file';
        openBytesInViewer(name, bytes, `${fm.archive.name}/${full}`);
        renderStorage();
      } catch (err) { toast(err?.message || 'Could not open this archive file.'); }
      return;
    }
    const viewAct = t.closest('[data-fm]')?.dataset.fm;
    if (viewAct === 'viewer-save' && fm.viewer?.bytes) {
      saveBytesToDevice(fm.viewer.name || 'file', fm.viewer.bytes, mimeForName(fm.viewer.name || 'file'));
      return;
    }
    if (viewAct === 'viewer-close') {
      resetViewerState(); renderStorage(); return;
    }
    if (viewAct === 'viewer-back') {
      if (fm.viewer) {
        clearViewerResources();
        fm._viewReq = (fm._viewReq || 0) + 1;
        fm.viewer = null;
      } else if (fm.archive) {
        const prefix = fm.archive.prefix || '';
        if (prefix) fm.archive.prefix = prefix.replace(/\/$/, '').replace(/[^/]*$/, '');
        else fm.archive = null;
      }
      renderStorage(); return;
    }
    const menuAct = t.closest('[data-fm-act]')?.dataset.fmAct;
    if (menuAct) {
      const m = fm.menu;
      const closeMenu = () => { fm.menu = null; renderStorage(); };
      if (!m || menuAct === 'close-menu') { closeMenu(); return; }
      try {
        if (menuAct === 'details') {
          const when = m.updatedAt ? new Date(m.updatedAt).toLocaleString() : '';
          toast(`${m.name}\n${m.dir ? 'Folder' : formatBytes(m.size||0)}${when ? '\n'+when : ''}`, 5000);
          return;
        }
        if (menuAct === 'open') {
          fm.menu = null;
          if (m.source === 'drive') {
            if (m.dir) { fm.drivePath = [...(fm.drivePath||[]), { id:m.id, name:m.name }]; loadDriveFolder(m.id, true); return; }
            await openPreviewForDrive(m.id, m.name, m.mime, m.size);
            return;
          }
          if (m.source === 'jarvis') {
            if (m.dir) { fm.path = m.path; saveFmLast(); renderStorage(); return; }
            if (isArchiveName(m.name)) { toast('Open archives from Google Drive or Mobile Storage.'); return; }
            const file = Vault.read(m.path); if (!file) { toast('File not found.'); return; }
            fm.viewer = { kind: 'text', source: 'jarvis', name: m.name, text: file.text }; renderStorage(); return;
          }
          if (m.source === 'mobile') {
            if (m.dir) { fm.mobilePath = m.path; resetViewerState(); saveFmLast(); renderStorage(); return; }
            await openPreviewForMobile(m.path, m.name, m.mime, m.size);
            return;
          }
        }
        if (menuAct === 'rename') {
          const nn = await fmPrompt('RENAME', 'Enter a new name for this item:', m.name);
          if (!nn || !nn.trim() || nn.trim() === m.name) return;
          if (m.source === 'drive') await Drive.renameFile(m.id, nn.trim());
          else if (m.source === 'jarvis') { const res = Vault.rename(m.path, nn.trim()); if (!res.ok) throw new Error(res.error||'Rename failed'); }
          else nativeFileAction('rename', m.path, nn.trim());
          fm.menu = null; toast('Renamed.');
          if (m.source === 'drive') await loadDriveFolder(fm.driveFolderId || null, true); else renderStorage();
          return;
        }
        if (menuAct === 'delete') {
          if (!await fmConfirm('DELETE ITEM', `Delete "${m.name}"? This cannot be undone.`, true)) return;
          if (m.source === 'drive') {
            await Drive.deleteFile(m.id);
            if (m.dir && (fm.drivePath || []).some(p => /^tools$/i.test(String(p.name || '')))) {
              try { await ToolServer.verifyInstalled(); } catch {}
            }
          }
          else if (m.source === 'jarvis') { const res = Vault.remove(m.path); if (!res.ok) throw new Error(res.error||'Delete failed'); }
          else nativeFileAction('delete', m.path);
          fm.menu = null; toast('Deleted.');
          if (m.source === 'drive') await loadDriveFolder(fm.driveFolderId || null, true); else renderStorage();
          return;
        }
        if (menuAct === 'copy') {
          if (m.source === 'drive') {
            if (m.dir) { toast('Folder copy is not supported yet.'); return; }
            await Drive.copyFile(m.id, `Copy of ${m.name}`, fm.driveFolderId || fm.driveRootId || null);
            fm.menu = null; toast('Copied.'); await loadDriveFolder(fm.driveFolderId || null, true); return;
          }
          if (m.source === 'jarvis') {
            const file = Vault.read(m.path); if (!file) { toast('File not found.'); return; }
            const base = m.name.replace(/(\.[^.]+)?$/, ' copy$1');
            const res = Vault.write((fm.path==='/'?'':fm.path) + '/' + base, file.text, { overwrite:false });
            if (!res.ok) throw new Error(res.error||'Copy failed');
            fm.menu=null; toast('Copied.'); renderStorage(); return;
          }
          if (m.source === 'mobile') {
            const here = (fm.mobilePath || '/storage/emulated/0').replace(/\/+$/, '');
            const copyName = m.name.replace(/(\.[^.]+)?$/, ' copy$1');
            nativeFileAction('copy', m.path, here + '/' + copyName);
            fm.menu = null; toast('Copied.'); renderStorage(); return;
          }
        }
        if (menuAct === 'move') {
          if (m.source === 'drive') {
            const dest = await fmPrompt('MOVE', 'Destination folder inside JARVIS STORAGE (Projects, Documents, Media, App Data…):', 'Projects');
            if (!dest || !dest.trim()) return;
            const st = await Drive.ensureStructure();
            const targetId = st.folders[dest] || st.folders[dest.trim()] || null;
            if (!targetId) { toast('Folder not found. Use: Projects, Documents, Media, Models, App Data, Tools, Downloads.'); return; }
            await Drive.moveFile(m.id, targetId, fm.driveFolderId || '');
            fm.menu=null; toast('Moved.'); await loadDriveFolder(fm.driveFolderId || null, true); return;
          }
          if (m.source === 'jarvis') {
            const dest = await fmPrompt('MOVE', 'Destination folder path:', '/projects');
            if (!dest || !dest.trim()) return;
            const res = Vault.move(m.path, dest.trim());
            if (!res.ok) throw new Error(res.error||'Move failed');
            fm.menu=null; toast('Moved.'); renderStorage(); return;
          }
          if (m.source === 'mobile') {
            const dest = await fmPrompt('MOVE', 'Destination folder path:', fm.mobilePath || '/storage/emulated/0');
            if (!dest || !dest.trim()) return;
            nativeFileAction('move', m.path, dest.trim());
            fm.menu = null; toast('Moved.'); renderStorage(); return;
          }
        }
        if (menuAct === 'download') {
          if (m.source === 'drive') {
            const bytes = await Drive.downloadBytes(m.id);
            const nat = nativeStorage();
            if (nat && typeof nat.writeDownloadBase64 === 'function') {
              let bin=''; for (let i=0;i<bytes.length;i+=0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i,i+0x8000));
              const res = JSON.parse(nat.writeDownloadBase64(m.name, btoa(bin)));
              toast(res.ok ? `Saved to Download/${m.name}` : (res.error || 'Save failed.'));
            } else {
              const blob = new Blob([bytes]); const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=m.name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),2000);
              toast(`Downloaded ${m.name}`);
            }
            return;
          }
          if (m.source === 'jarvis') {
            const file = Vault.read(m.path); if (!file) { toast('File not found.'); return; }
            const nat = nativeStorage();
            if (nat && typeof nat.writeDownloadBase64 === 'function') {
              const bytes = new TextEncoder().encode(file.text);
              let bin=''; for (let i=0;i<bytes.length;i+=0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i,i+0x8000));
              const res = JSON.parse(nat.writeDownloadBase64(m.name, btoa(bin)));
              toast(res.ok ? `Saved to Download/${m.name}` : (res.error || 'Save failed.'));
              return;
            }
            const blob = new Blob([file.text], {type:'text/plain;charset=utf-8'});
            const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=m.name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),2000);
            toast(`Downloaded ${m.name}`); return;
          }
          if (m.source === 'mobile') {
            const nat = nativeStorage();
            if (!nat || typeof nat.writeDownloadBase64 !== 'function') { toast('Save to device needs the latest APK.'); return; }
            const res = JSON.parse(nat.writeDownloadBase64(m.name, JSON.parse(nat.readFileBase64(m.path)).base64));
            toast(res.ok ? `Saved to Download/${m.name}` : (res.error || 'Save failed.'));
            return;
          }
        }
        toast('Action not available.');
      } catch (err) { toast(err?.message || 'Action failed.'); }
      return;
    }

    const driveItem = t.closest('[data-fm-drive]');
    if (driveItem) {
      const id = driveItem.dataset.fmDrive;
      const name = driveItem.dataset.fmDriveName || 'file';
      const isDir = driveItem.dataset.fmDir === '1';
      if (isDir) {
        fm.menu = null;
        fm.drivePath = [...(fm.drivePath||[]), { id, name }];
        loadDriveFolder(id, true);
        return;
      }
      // Plain tap opens the file directly; the ⋯ button still opens options.
      await openPreviewForDrive(id, name, driveItem.dataset.fmMime||'', Number(driveItem.dataset.fmSize||0));
      return;
    }

    const act = t.closest('[data-fm]')?.dataset.fm;
    if (!act) return;

    if (act === 'sort') {
      fm.sort = fm.sort === 'name' ? 'newest' : fm.sort === 'newest' ? 'size' : 'name';
      renderStorage();
      return;
    }
    if (act === 'newfolder') {
      const name = String(await fmPrompt('NEW FOLDER', 'Folder name in the current location:', '') || '').trim();
      if (!name) return;
      if (fm.root === 'jarvis' && Drive.connected()) {
        fmSetPanel('busy', 'CREATING FOLDER', `Creating folder "${name}" in Google Drive…`);
        try {
          await Drive.createFolder(name, fm.driveFolderId || fm.driveRootId);
          fmClearPanel();
          await loadDriveFolder(fm.driveFolderId || null, true);
          toast(`Folder "${name}" created in Google Drive.`);
        } catch (err) {
          fmClearPanel();
          toast(err.message || 'Could not create folder.');
        }
        return;
      }
      const res = Vault.mkdir(fm.path + '/' + name.replace(/[\/\\]/g, '_'));
      if (!res.ok) toast(res.error);
      renderStorage();
      return;
    }
    if (act === 'drive-home') {
      if (Drive.connected()) {
        fm.drivePath = [];
        fm.preview = null; fm.viewer = null; fm.archive = null;
        loadDriveFolder(fm.driveRootId || null, true);
      }
      return;
    }
    if (act === 'newfile') {
      const name = String(await fmPrompt('NEW FILE', 'File name (for example notes.txt):', '') || '').trim();
      if (!name) return;
      const text = String(await fmPrompt('FILE CONTENT', 'Leave empty for a blank file:', '') || '');
      if (fm.root === 'jarvis' && Drive.connected()) {
        try { await Drive.upload(name, text, fm.driveFolderId || fm.driveRootId); await loadDriveFolder(fm.driveFolderId || null); toast('File created.'); }
        catch (err) { toast(err.message || 'Could not create file.'); }
        return;
      }
      const res = Vault.write(fm.path + '/' + name.replace(/[\/\\]/g, '_'), text, { overwrite: false });
      toast(res.ok ? 'File created.' : res.error);
      renderStorage();
      return;
    }
    if (act === 'upload') { $('fmUpload')?.click(); return; }
    if (act === 'export') {
      const blob = new Blob([Vault.exportAll()], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'jarvis-storage-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      toast('Vault exported as a JSON backup.');
      return;
    }
    if (act === 'preview-close') {
      if (fm.preview?.imageUrl?.startsWith('blob:')) { try { URL.revokeObjectURL(fm.preview.imageUrl); } catch {} }
      fm.preview = null; fm.viewer = null; fm.archive = null; renderStorage(); return;
    }
    if (act === 'preview-save') {
      if (!fm.preview) return;
      try {
        const { folder, kind } = await targetDriveFolderFor(fm.preview.name, fm.preview.mime, fm.preview.path);
        await Drive.upload(fm.preview.name, fm.preview.text, folder);
        toast(`Saved to JARVIS STORAGE / ${kind}`);
        showUploadedInDrive(folder, kind);
      } catch (err) { toast(err.message || 'Drive upload failed.'); }
      return;
    }
    if (act === 'preview-upload-drive') {
      if (!fm.preview) return;
      if (!Drive.connected()) {
        toast('Connect Google Drive in JARVIS STORAGE first.');
        openStorage('jarvis');
        return;
      }
      try {
        toast('Uploading to JARVIS STORAGE…');
        const mime = fm.preview.mime || mimeForName(fm.preview.name);
        const { folder, kind } = await targetDriveFolderFor(fm.preview.name, mime, fm.preview.path);
        if (fm.preview.text != null) {
          await Drive.upload(fm.preview.name, fm.preview.text, folder);
        } else {
          const nat = nativeStorage();
          const fRes = JSON.parse(nat.readFileBase64(fm.preview.path));
          if (!fRes.ok) { toast(fRes.error || 'Cannot read file'); return; }
          const bin = atob(fRes.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          await Drive.uploadBinary(fm.preview.name, bytes, mime, folder);
        }
        toast(`Saved to JARVIS STORAGE / ${kind}`);
        showUploadedInDrive(folder, kind);
      } catch (err) { toast(err.message || 'Drive upload failed.'); }
      return;
    }
    if (act === 'preview-import') {
      if (!fm.preview || fm.preview.text == null) return;
      const res = Vault.write('/imports/' + fm.preview.name.replace(/[\/\\]/g, '_'), fm.preview.text, { overwrite: false });
      toast(res.ok ? 'Copied into JARVIS STORAGE /imports.' : res.error);
      if (res.ok) { fm.root = 'jarvis'; fm.path = '/imports'; fm.preview = null; fm.viewer = null; fm.archive = null; renderStorage(); }
      return;
    }
    if (act === 'mobile-pick') {
      $('fmFolderPick')?.click();
      return;
    }
    if (act === 'mobile-permission') {
      try {
        const nat = nativeStorage();
        if (typeof nat.requestStoragePermission === 'function') nat.requestStoragePermission();
        else nat.openAllFilesSettings();
        toast('Allow file access, then return here.');
      } catch { toast('Could not request storage permission.'); }
      return;
    }
    if (act === 'drive-search') {
      const q = ($('fmDriveSearch')?.value || '').trim();
      fm.driveQuery = q;
      if (!q) { loadDriveFolder(fm.driveFolderId || null); return; }
      fm.driveLoading = true; renderStorage();
      try { fm.driveFiles = await Drive.search(q); } catch (err) { toast(err.message || 'Search failed'); }
      finally { fm.driveLoading = false; renderStorage(); }
      return;
    }
    if (act === 'drive-panel-close') {
      cancelDrivePanel(true);
      return;
    }
    if (act === 'drive-organize') {
      try {
        fmSetPanel('busy', 'ORGANIZING STORAGE', 'Organizing JARVIS storage folders and files. Please wait.');
        const res = await Drive.organizeExisting();
        toast(res.moved > 0 ? `Organized ${res.moved} file(s) into JARVIS folders.` : 'Drive folders are organized!');
        await loadDriveFolder(fm.driveFolderId || null);
      } catch (err) { toast(err.message || 'Organize failed.'); }
      finally { fmClearPanel(); }
      return;
    }
    // ---- Google Drive ----
    if (act === 'drive-open' || act === 'drive-connect') {
      if (!Drive.configured() && window.JARVIS_DRIVE_CLIENT_ID) Drive.setClientId(window.JARVIS_DRIVE_CLIENT_ID);
      if (!Drive.configured()) Drive.scanDownloadClientJson?.();
      if (!Drive.configured()) {
        const sheet = $('driveConnect');
        if (sheet) sheet.hidden = false;
        const inp = $('driveClientId');
        if (inp) inp.value = Drive.clientId() || '';
        const sec = $('driveClientSecret');
        if (sec) sec.value = Drive.clientSecret?.() || '';
        return;
      }
      try {
        localStorage.setItem('jarvis_open_storage_after_auth', String(Date.now()));
        fmSetPanel('signing', 'SIGNING IN WITH GOOGLE', 'Opening secure Google sign-in. Return here after login to connect storage.');
        await Drive.connect();
      } catch (err) {
        fmSetPanel('failed', 'SIGN IN FAILED', err?.message || 'Could not open Google sign-in.');
      }
      return;
    }
    if (act === 'drive-disconnect') {
      Drive.disconnect();
      fm.showingDrive = false;
      fm.driveFiles = [];
      fm.drivePath = [];
      fm.driveFolderId = null;
      fm.driveQuota = null;
      toast('Google Drive disconnected.');
      renderStorage();
      return;
    }
    if (act === 'drive-list') {
      if (fm.showingDrive) { fm.showingDrive = false; renderStorage(); return; }
      try {
        fm.driveFiles = await Drive.list();
        fm.showingDrive = true;
        renderStorage();
      } catch (err) { toast(err.message || 'Could not read Drive.'); }
      return;
    }
    if (act === 'drive-sync') {
      try {
        fmSetPanel('busy', 'SYNCING STORAGE', 'Syncing App Data & Projects to Google Drive…');
        await window.__jarvisMirrorDrive?.();
        fmClearPanel();
        toast('App Data & Projects synced to JARVIS STORAGE.');
        if (Drive.connected()) await loadDriveFolder(fm.driveFolderId || null, true);
      } catch (err) {
        fmClearPanel();
        toast(err.message || 'Sync failed.');
      }
      return;
    }
    if (act === 'account-sync') {
      try {
        cloudRestoreDone = false;
        await syncCloudToLocal();
        Store.reloadFromStorage();
        refreshFromStore();
        toast(cloudRestoreDone ? 'Account workspace synced.' : 'Cloud unreachable. Local data kept safe.');
      } catch { toast('Cloud unreachable. Local data kept safe.'); }
      return;
    }

  });

  // File inputs are global (created per render), so listen once on the body.
  document.addEventListener('change', async (e) => {
    if (e.target.id === 'fmUpload') {
      const files = Array.from(e.target.files || []);
      let ok = 0;
      for (const f of files) {
        if (f.size > 15 * 1024 * 1024) { toast(f.name + ' is too large (max 15 MB).'); continue; }
        try {
          if (fm.root === 'jarvis' && Drive.connected()) {
            const buf = await f.arrayBuffer();
            const mime = f.type || mimeForName(f.name);
            const curName = fm.drivePath?.length ? fm.drivePath[fm.drivePath.length - 1].name : '';
            const { folder, kind } = await targetDriveFolderFor(f.name, mime, '', fm.driveFolderId, curName);
            await Drive.uploadBinary(f.name, new Uint8Array(buf), mime, folder);
            if (f === files[files.length - 1]) showUploadedInDrive(folder, kind);
            ok++;
          } else {
            const text = await f.text();
            const res = Vault.write(fm.path + '/' + f.name.replace(/[\/\\]/g, '_'), text, { overwrite: false });
            if (res.ok) ok++;
          }
        } catch { /* ignore */ }
      }
      e.target.value = '';
      toast(ok + ' file(s) uploaded.');
      if (fm.root === 'jarvis' && Drive.connected()) await loadDriveFolder(fm.driveFolderId || null);
      else renderStorage();
      return;
    }
    if (e.target.id === 'fmFolderPick') {
      const files = Array.from(e.target.files || []);
      fm.preview = null; fm.viewer = null; fm.archive = null;
      if (!files.length) return;
      fm.root = 'mobile';
      // Show the picked folder as a flat list in the preview area.
      fm.mobilePath = (files[0].webkitRelativePath || '').split('/')[0] || 'Selected folder';
      const listing = files.slice(0, 300).map(f => ({
        name: f.webkitRelativePath || f.name,
        path: f.webkitRelativePath || f.name,
        dir: false,
        size: f.size,
        file: f,
      }));
      const rows = listing.map(f => `
        <div class="fm-item" data-fm-picked="${escapeHtml(f.path)}">
          <span class="fm-ico">${fileIcon(false)}</span>
          <span class="fm-name"><b>${escapeHtml(f.name)}</b><span>${formatBytes(f.size)}</span></span>
          <span class="fm-arrow">👁</span>
        </div>`).join('');
      if ($('toolBody')) {
        $('toolBody').innerHTML = `
          <div class="fm-path"><span data-fm-pick-root="1">‹ STORAGE</span><span> / Mobile Storage · ${escapeHtml(fm.mobilePath)} · ${files.length} file(s)</span></div>
          <div class="fm-list">${rows}</div>
          <div class="tool-note">Browser folder view. Tap a text file to preview it; the APK can browse the whole phone.</div>`;
      }
      window.__fmPicked = listing;
      return;
    }
  });

  // Preview a file chosen with the browser folder picker.
  $('toolBody')?.addEventListener('click', async (e) => {
    const picked = e.target.closest('[data-fm-picked]');
    if (!picked) return;
    const list = window.__fmPicked || [];
    const f = list.find(x => x.path === picked.dataset.fmPicked);
    if (!f?.file) return;
    if (f.file.size > 32 * 1024 * 1024) { toast('File is too large (max 32 MB).'); return; }
    try {
      const buf = new Uint8Array(await f.file.arrayBuffer());
      openBytesInViewer(f.name, buf, 'Mobile Picker', f.file.type || '');
      renderStorage();
    } catch { toast('Cannot preview this file.'); }
  });


  // ===== Back / gesture navigation (Android back button + browser) =====
  let lastBackAt = 0;
  const closeTopUi = () => {
    if ($('fmDialog')?.hidden === false) {
      fmResolveDialog($('fmDialogInput') ? null : false);
      return true;
    }
    if (fm.menu && isSheetActive('STORAGE')) {
      fm.menu = null;
      renderStorage();
      return true;
    }
    // Back while the sign/prepare panel is up: dismiss it first and tell the
    // user the sign-in did not complete, without blocking the rest of the app.
    if (fm.drivePanel && isSheetActive('STORAGE')) {
      cancelDrivePanel(true);
      return true;
    }
    const dc = $('driveConnect');
    if (dc && !dc.hidden) { dc.hidden = true; return true; }
    const openPaneEl = Array.from(document.querySelectorAll('.screen-pane.open')).pop();
    if (openPaneEl) {
      closePane(openPaneEl.id);
      return true;
    }
    if (toolSheet && !toolSheet.hidden) {
      // In storage, go up one level before closing the screen.
      if (isSheetActive('STORAGE')) {
        if (fm.viewer || fm.archive || fm.preview) {
          if (fm.viewer) {
            clearViewerResources();
            fm._viewReq = (fm._viewReq || 0) + 1;
            fm.viewer = null;
          } else if (fm.archive) {
            const prefix = fm.archive.prefix || '';
            if (prefix) fm.archive.prefix = prefix.replace(/\/$/, '').replace(/[^/]*$/, '');
            else fm.archive = null;
          } else fm.preview = null;
          renderStorage(); return true;
        }
        if (fm.root === 'mobile' && fm.mobilePath) {
          const base = (fm.mobilePath || '').replace(/\/+$/, '');
          let rootDir = '/storage/emulated/0';
          try { rootDir = JSON.parse(nativeStorage().storageState()).root || rootDir; } catch {}
          if (base !== rootDir && base.length > rootDir.length) {
            const cut = base.lastIndexOf('/');
            fm.mobilePath = cut >= rootDir.length ? base.slice(0, cut) : rootDir;
            renderStorage();
            return true;
          }
        }
        if (fm.root === 'jarvis' && fm.drivePath && fm.drivePath.length > 0) {
          fm.drivePath = fm.drivePath.slice(0, -1);
          const parent = fm.drivePath.length ? fm.drivePath[fm.drivePath.length - 1].id : (fm.driveRootId || null);
          loadDriveFolder(parent);
          return true;
        }
        if (fm.root === 'jarvis' && fm.path && fm.path !== '/') {
          const parts = fm.path.split('/').filter(Boolean);
          parts.pop();
          fm.path = '/' + parts.join('/');
          renderStorage();
          return true;
        }
        // back from inside a storage folder -> go to storage root picker
        if (fm.root === 'mobile' || fm.root === 'jarvis') { openStorage(); return true; }
      }
      closeTool();
      return true;
    }
    return false;
  };

  window.__jarvisBack = () => {
    if (closeTopUi()) return true;
    const now = Date.now();
    if (now - lastBackAt < 2000) {
      try { window.JarvisNative?.exitApp?.(); } catch {}
      try { navigator.app?.exitApp?.(); } catch {}
      return false;
    }
    lastBackAt = now;
    toast('Press Back again to exit JARVIS', 2000);
    return true;
  };

  try {
    history.pushState({ jarvis: 'root' }, '');
    window.addEventListener('popstate', () => {
      const handled = window.__jarvisBack();
      if (handled) {
        try { history.pushState({ jarvis: 'root' }, ''); } catch {}
      }
    });
  } catch {}

  // HUD top & dock buttons
  $('btnOpenChat')?.addEventListener('click', () => openPane('chatView'));
  $('btnOpenSettings')?.addEventListener('click', () => openPane('setView'));
  $('btnDrawerDock')?.addEventListener('click', () => { activeDrawerTab = 'tasks'; renderDrawer(); openPane('drawerView'); });
  $('btnScreenShareDock')?.addEventListener('click', () => {
    toast('Screen share is not available yet.');
    speakImmediate('Screen share is not available yet.');
  });

  $('btnMicDock')?.addEventListener('click', toggleHomeMic);

  // Chat screen buttons
  $('btnChatBack')?.addEventListener('click', () => closePane('chatView'));
  $('btnChatDrawer')?.addEventListener('click', () => { renderDrawer(); openPane('drawerView'); });
  $('btnChatSettings')?.addEventListener('click', () => openPane('setView'));
  $('btnBannerSettings')?.addEventListener('click', () => openPane('setView'));
  $('btnAutoSpeak')?.addEventListener('click', () => {
    const cur = Store.getSettings().autoSpeak;
    Store.updateSettings({ autoSpeak: !cur });
    if (cur) {
      GeminiTTS.stop();
      if (activeSync) activeSync.renderer.forceComplete();
    } else if (Store.getSettings().ttsEngine === 'gemini') {
      LiveTts.preconnect();
    }
  });
  $('btnStopVoice')?.addEventListener('click', () => {
    GeminiTTS.stop();
    if (activeSync) activeSync.renderer.forceComplete();
    AudioEngine.interruptPlayback();
  });

  $('execToggle')?.addEventListener('click', () => {
    const list = $('execList');
    if (list) list.hidden = !list.hidden;
  });

  // Chat composer
  const chatInput = $('chatInput');
  chatInput?.addEventListener('input', () => {
    chatInput.style.height = 'auto';
    chatInput.style.height = Math.min(chatInput.scrollHeight + 2, 120) + 'px';
    updateChatHeaderControls();
  });
  chatInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer:fine)').matches) {
      e.preventDefault();
      const t = chatInput.value;
      chatInput.value = '';
      chatInput.style.height = '';
      updateChatHeaderControls();
      submitChatText(t);
    }
  });
  $('btnChatSend')?.addEventListener('click', () => {
    const t = chatInput.value;
    chatInput.value = '';
    chatInput.style.height = '';
    updateChatHeaderControls();
    submitChatText(t);
  });

  // Quick starter prompts
  $('quickPrompts')?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-prompt]');
    if (b) submitChatText(b.dataset.prompt);
  });

  // Message actions (speak / retry)
  $('msgList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.dataset.id;
    const msg = Store.getActiveSession().messages.find(m => m.id === id);
    if (!msg) return;
    if (btn.dataset.act === 'speak') {
      // Do not stop the current playback: clicking SPEAK must not cancel
      // the speech that is already playing/queued.
      AudioEngine.unlock();
      GeminiTTS.enqueue(msg.text);
    } else if (btn.dataset.act === 'retry') {
      const msgs = Store.getActiveSession().messages;
      const lastUser = [...msgs].reverse().find(m => m.role === 'user');
      if (lastUser) submitChatText(lastUser.text);
    }
  });


  // PWA install support. The worker is network-only (never serves stale files).
  // Register a versioned URL so a new deploy is always picked up at once.
  if ('serviceWorker' in navigator) {
    const SW_BUILD = '2026-12-21-23';
    window.addEventListener('load', async () => {
      try {
        const reg = await navigator.serviceWorker.register('./sw.js?v=' + SW_BUILD, { updateViaCache: 'none' });
        reg.update().catch(() => {});
        // Drop any caches left by older app versions.
        if (window.caches) caches.keys().then((ks) => ks.forEach((k) => caches.delete(k))).catch(() => {});
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (sessionStorage.getItem('jarvis_sw_reloaded') === SW_BUILD) return;
          sessionStorage.setItem('jarvis_sw_reloaded', SW_BUILD);
          location.reload();
        });
      } catch (_) { /* no PWA support: app still works */ }
    });
  }

  // Drawer tabs & actions
  $('btnDrawerClose')?.addEventListener('click', () => closePane('drawerView'));
  $('drawerTabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    activeDrawerTab = b.dataset.tab;
    renderDrawer();
  });
  $('drawerBody')?.addEventListener('click', (e) => {
    if (e.target.id === 'btnNewSession') {
      Store.createSession('Mission ' + (Store.getSessions().length + 1));
      renderChatMessages();
      renderDrawer();
      closePane('drawerView');
      openPane('chatView');
      return;
    }
    if (e.target.id === 'btnAddTask') {
      const val = $('newTaskInput')?.value.trim();
      if (val) { Store.addTask(val); renderDrawer(); }
      return;
    }
    if (e.target.id === 'btnAddMem') {
      const k = $('newMemKey')?.value.trim();
      const v = $('newMemVal')?.value.trim();
      if (k && v) { Store.saveMemory(k, v); renderDrawer(); }
      return;
    }
    const openSid = e.target.closest('[data-open-session]')?.dataset.openSession;
    if (openSid) {
      Store.selectSession(openSid);
      renderChatMessages();
      closePane('drawerView');
      openPane('chatView');
      return;
    }
    const delSid = e.target.closest('[data-del-session]')?.dataset.delSession;
    if (delSid) { Store.deleteSession(delSid); renderChatMessages(); renderDrawer(); return; }
    const togTid = e.target.closest('[data-toggle-task]')?.dataset.toggleTask;
    if (togTid) { Store.toggleTask(togTid); renderDrawer(); return; }
    const delTid = e.target.closest('[data-del-task]')?.dataset.delTask;
    if (delTid) { Store.deleteTask(delTid); renderDrawer(); return; }
    const delMid = e.target.closest('[data-del-mem]')?.dataset.delMem;
    if (delMid) { Store.deleteMemory(delMid); renderDrawer(); return; }
  });

  // Settings events
  $('btnSetBack')?.addEventListener('click', () => closePane('setView'));
  $('settingsBody')?.addEventListener('click', async (e) => {
    const t = e.target;
    if (t.id === 'btnSaveUserTitle') {
      const inp = $('setUserTitle');
      const raw = String(inp?.value || '');
      Store.updateSettings({ userTitle: raw });
      const saved = Store.getSettings().userTitle || '';
      if (inp) inp.value = saved;
      toast(saved ? `Name saved: ${saved}` : 'Name/title cleared.');
      return;
    }
    const voiceBtn = t.closest('[data-voice]');
    if (voiceBtn) {
      const v = voiceBtn.dataset.voice;
      if (v === 'MYRAA') {
        Store.updateSettings({ voicePersona: 'myraa', ttsVoice: 'Kore' });
        toast('MYRAA (Female) voice selected.');
      } else if (v === 'ARLO') {
        Store.updateSettings({ voicePersona: 'arlo', ttsVoice: 'Orus' });
        toast('ARLO voice selected.');
      } else if (v === 'FINN') {
        Store.updateSettings({ voicePersona: 'finn', ttsVoice: 'Fenrir' });
        toast('FINN voice selected.');
      } else {
        Store.updateSettings({ voicePersona: 'jarvis', ttsVoice: 'Charon' });
        toast('JARVIS (Male) voice selected.');
      }
      updateChatHeaderControls();
      return;
    }
    if (t.id === 'btnSignOut') {
      if (t.dataset.busy) return;
      t.dataset.busy = '1';
      t.textContent = 'SIGNING OUT…';
      try {
        await Auth.signOut();
        resetWorkspaceForSwitch('');
        try { localStorage.removeItem('jarvis_had_session'); } catch {}
        // Ensure the login screen is visible even if the auth event is late.
        try { document.querySelectorAll('.screen-pane.open').forEach(p => p.classList.remove('open')); } catch (_) {}
        showAuthScreen();
        toast('Signed out.');
      } catch (err) {
        t.textContent = 'SIGN OUT';
        delete t.dataset.busy;
        toast('Could not sign out. Try again.');
      }
      return;
    }
    if (t.id === 'btnShowKey') {
      const inp = $('setApiKey');
      if (!inp) return;
      const show = inp.type === 'password';
      // Revealing an already-saved key: the field is cleared after SAVE, so
      // fill it from storage instead of showing an empty box.
      if (show && !inp.value) {
        const saved = cleanApiKey(Store.getSettings().apiKey || '');
        if (saved) {
          inp.value = saved;
          apiKeyDraft = saved;
        }
      }
      inp.type = show ? 'text' : 'password';
      t.textContent = show ? 'HIDE' : 'SHOW';
      t.setAttribute('aria-pressed', show ? 'true' : 'false');
      return;
    }
    if (t.id === 'btnPasteKey') {
      await pasteApiKey();
      return;
    }
    if (t.id === 'btnGetKey') {
      e.preventDefault();
      const url = 'https://aistudio.google.com/apikey';
      try {
        const win = window.open(url, '_blank', 'noopener');
        if (win) return;
      } catch { /* popup blocked */ }
      try {
        await navigator.clipboard.writeText(url);
        toast('Link copied — paste it in the browser: aistudio.google.com/apikey', 8000);
      } catch {
        toast('Go to: aistudio.google.com/apikey', 8000);
      }
      return;
    }
    if (t.id === 'btnSaveKey' || t.id === 'btnTestKey') {
      const typed = cleanApiKey($('setApiKey')?.value || apiKeyDraft || '');
      if (t.id === 'btnSaveKey') {
        if (!typed) {
          apiTestBanner = { msg: 'Set the API key first (PASTE or GET FREE KEY).', cls: 'bad' };
          paintApiStatus();
          toast('No API key. Get a free key from aistudio.google.com/apikey.', 5500);
          return;
        }
        Store.updateSettings({ apiKey: typed });
        Store.setLastInteractionId(null);
        LiveTts.close();
        if (Store.getSettings().autoSpeak && Store.getSettings().ttsEngine === 'gemini') {
          LiveTts.preconnect();
        }
        apiKeyDraft = '';
        const inp = $('setApiKey');
        if (inp) inp.value = '';
        apiTestBanner = { msg: 'Saved ✓ — connection check running…', cls: '' };
        paintApiStatus();
        HUD.log('[SYS] API KEY SAVED', 'ok');
        // Make sure REMOVE shows up right away without rebuilding the card.
        if (!$('btnRemoveKey')) {
          const row = $('btnTestKey')?.parentElement;
          if (row) {
            const rm = document.createElement('button');
            rm.className = 'rst';
            rm.id = 'btnRemoveKey';
            rm.type = 'button';
            rm.textContent = 'REMOVE';
            row.appendChild(rm);
          }
        }
      } else if (typed && typed !== Store.getSettings().apiKey) {
        Store.updateSettings({ apiKey: typed });
        Store.setLastInteractionId(null);
        apiKeyDraft = '';
      }
      await runApiTest();
      cloudRestoreDone = true;
      await flushCloudSave();
      // Refresh the "saved" hint / REMOVE button without rebuilding the inputs.
      const stat = $('apiTestStat');
      if (stat) stat.textContent = apiTestBanner.msg;
      const hint = $('apiKeyHint');
      if (hint) {
        const key = Store.getSettings().apiKey;
        hint.textContent = key ? 'Saved locally · last 4 chars ••••' + key.slice(-4) : 'Free key from aistudio.google.com/apikey';
      }
      return;
    }
    if (t.id === 'btnRemoveKey') {
      apiTestBanner = { msg: 'Key removed.', cls: '' };
      apiKeyDraft = '';
      Store.updateSettings({ apiKey: '' });
      Store.setLastInteractionId(null);
      try { chatLive?.stop(); } catch { /* ignore */ }
      chatLive = null;
      chatLiveReady = null;
      chatLivePrimed = false;
      cloudRestoreDone = true;
      await flushCloudSave();
      renderSettings();
      return;
    }
    if (t.id === 'btnResetSettings') {
      Store.resetSettings();
      return;
    }
    const core = t.closest('[data-core]')?.dataset.core;
    if (core) { Store.updateSettings({ coreModel: core }); Store.setLastInteractionId(null); return; }
    const live = t.closest('[data-live]')?.dataset.live;
    if (live) { Store.updateSettings({ liveModel: live }); return; }
    const tts = t.closest('[data-tts]')?.dataset.tts;
    if (tts) { Store.updateSettings({ ttsModel: tts }); return; }
    const stt = t.closest('[data-stt]')?.dataset.stt;
    if (stt) {
      Store.updateSettings({ sttModel: stt });
      toast(stt === 'gemini-3.5-flash-lite' ? 'Fast speech model selected.' : 'Accurate speech model selected.');
      return;
    }
    const lang = t.closest('[data-lang]')?.dataset.lang;
    if (lang) { Store.updateSettings({ lang }); return; }
    const tg = t.closest('[data-tg]')?.dataset.tg;
    if (tg) {
      const settings = Store.getSettings();
      const next = !settings[tg];
      if ((tg === 'ownerLock' || tg === 'ownerOutside')
        && next && !(Array.isArray(settings.voiceProfiles) && settings.voiceProfiles.length)) {
        toast('Enrol the owner voice first (OWNER VOICE ID).');
        return;
      }
      Store.updateSettings({ [tg]: next });
      if (tg === 'autoSpeak') {
        if (next && Store.getSettings().ttsEngine === 'gemini') LiveTts.preconnect();
        else if (!next) {
          GeminiTTS.stop();
          if (activeSync) activeSync.renderer.forceComplete();
        }
      }
      return;
    }
    const act = t.closest('[data-act]')?.dataset.act;
    if (act) {
      if (act === 'enrollOwner') enrollVoiceProfile(0);
      else if (act === 'enrollFamily') enrollVoiceProfile(1);
      else if (act === 'clearVoices') {
        if (await fmConfirm('REMOVE VOICE PROFILES', 'Remove every enrolled voice profile?', true)) {
          Store.updateSettings({ voiceProfiles: [], ownerLock: false, ownerOutside: false });
          toast('Voice profiles removed.');
          renderSettings();
        }
      }
      return;
    }
  });

  async function enrollVoiceProfile(rank) {
    const isOwner = rank === 0;
    let name = isOwner ? 'Owner' : String(await fmPrompt('VOICE NAME', 'Name for this family voice:', '') || '').trim();
    if (!name) return;
    name = name.slice(0, 24);
    if (isChatBusy) { toast('Wait for the current reply to finish, then enrol.'); return; }
    try {
      micKeepListening = false;
      if (AudioEngine.isMicActive()) await AudioEngine.stopMicStream();
      try { liveSession?.stop?.(); } catch {}
      try { chatLive?.interrupt?.(); } catch {}
      if (isRecordingClip && wavRecorder) {
        try { await wavRecorder.stop(); } catch {}
        wavRecorder = null;
        isRecordingClip = false;
      }
      toast('Recording 4 seconds — say a normal sentence.', 3000);
      const rec = await AudioEngine.startWavRecorder();
      await new Promise(r => setTimeout(r, 4000));
      const clip = await rec.stop();
      if (!clip || clip.durationSec < 2) { toast('Too short. Try again.'); return; }
      const res = VoiceID.addProfile(Store.getSettings().voiceProfiles || [], clip.base64, name, rank);
      if (!res.ok) { toast('Could not read that voice. Try again in a quieter place.'); return; }
      Store.updateSettings({ voiceProfiles: res.profiles, ownerLock: true });
      HUD.log(`[VOICE ID] enrolled ${name} · rank ${rank}`, 'ok');
      toast(`${name} enrolled. Owner Voice Lock is on.`);
      renderSettings();
    } catch (e) {
      toast('Mic error: ' + (e?.message || e));
    }
  }

  $('settingsBody')?.addEventListener('input', (e) => {
    if (e.target.id === 'setApiKey') apiKeyDraft = e.target.value;
  });

  $('settingsBody')?.addEventListener('keydown', (e) => {
    if (e.target.id === 'setApiKey' && e.key === 'Enter') {
      e.preventDefault();
      e.target.blur();
      $('btnSaveKey')?.click();
    }
  });

  $('settingsBody')?.addEventListener('change', (e) => {
    if (e.target.id === 'setVoice') {
      const v = e.target.value;
      if (v === 'JARVIS') {
        Store.updateSettings({ voicePersona: 'jarvis', ttsVoice: 'Charon' });
        toast('JARVIS (Male) voice selected.');
      } else if (v === 'MYRAA') {
        Store.updateSettings({ voicePersona: 'myraa', ttsVoice: 'Kore' });
        toast('MYRAA (Female) voice selected.');
      } else {
        // Raw Gemini voice name
        const female = ['Kore','Aoede','Zephyr'];
        Store.updateSettings({ voicePersona: female.includes(v) ? 'myraa' : 'jarvis', ttsVoice: v });
        toast('Voice selected: ' + v);
      }
    }
    if (e.target.id === 'setStt') Store.updateSettings({ sttModel: e.target.value });
  });
}

let _appStarted = false;
function startAppOnce() {
  if (_appStarted) return;
  _appStarted = true;
  init();
}

function refreshFromStore() {
  try {
    renderModes();
    renderExecLog();
    renderChatMessages();
    updateChatHeaderControls();
    updateTasksBadge();
    renderSettings();
    renderDrawer();
    const s = Store.getSettings();
    setChatStatus(s.apiKey ? 'ready' : 'unavailable');
    if (s.apiKey && s.apiKey !== _apiTestedKey) {
      runApiTest(true);
    } else if (!s.apiKey && _apiTestedKey) {
      _apiTestedKey = '';
      apiTestBanner = { msg: '', cls: '' };
      paintApiStatus();
    }
    if (s.apiKey && s.autoSpeak && s.ttsEngine === 'gemini') {
      try { LiveTts.preconnect(); } catch {}
    }
  } catch (e) { console.warn('refresh failed', e); }
}

async function enterAppFromCloud() {
  // Loading UI is finished; the passcode lock must still appear after login.
  window.__jarvisSkipIntro = true;
  const cu = Auth.currentUser();
  if (cu?.uid) resetWorkspaceForSwitch(cu.uid);
  // Restore cloud data BEFORE revealing the Home HUD so restored API key, chats,
  // and settings appear immediately without showing an empty flash.
  try {
    await Promise.race([
      syncCloudToLocal(),
      new Promise(r => setTimeout(r, 2500)),
    ]);
    Store.reloadFromStorage();
  } catch (e) { console.warn(e); }
  hideAuth();
  document.documentElement.classList.remove('intro', 'lock');
  startAppOnce();
  refreshFromStore();
  finishBootLoader();
  restoreVaultFromCloud().catch(() => {});
}

let _authHandledUser = false;
let _authListenerBound = false;
let authSubmitInFlight = false;
let restoringSession = false;

// One Firebase auth listener for the whole app. Bound only after Auth.init()
// succeeds, so a slow first import can never leave the login form dead.
function bindAuthListener() {
  if (_authListenerBound || !Auth.ready) return;
  _authListenerBound = true;
  Auth.onChange(handleAuthUser);
}

function handleAuthUser(user) {
  if (user) {
    // The explicit login handler validates the account and workspace first;
    // ignore the listener until it has finished so a rejected account can
    // never slip into the app.
    if (authSubmitInFlight) return;
    restoringSession = false;
    try { localStorage.setItem('jarvis_had_session', '1'); } catch {}
    if (user.email) {
      if (user.email.endsWith('@jarvis-user.local')) {
        rememberIdentifier('phone', user.email.replace(/^p/, '').replace(/@jarvis-user\.local$/, ''));
      } else {
        rememberIdentifier('gmail', user.email);
      }
    }
    // Token refreshes also fire this; one entry per sign-in is enough.
    if (_authHandledUser) return;
    _authHandledUser = true;
    enterAppFromCloud();
  } else {
    _authHandledUser = false;
    // During startup, Firebase may emit a transient null before persistence is
    // restored. Never wipe the session marker or force login in that window.
    if (restoringSession || authSubmitInFlight) return;
    try { localStorage.removeItem('jarvis_had_session'); } catch {}
    sessionStorage.removeItem('jarvis_auth_synced');
    const host = $('authHost');
    if (host && !host.hidden) return;
    const passEl = $('authPass');
    if (passEl) passEl.value = '';
    authMode = 'login';
    hideVerifyBox();
    updateAuthUI();
    showAuthScreen();
    finishBootLoader();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  // The boot overlay IS the loading UI. Skip the secondary intro everywhere,
  // but always keep the passcode lock enabled (it is the password screen).
  window.__jarvisBootManagedIntro = true;
  window.__jarvisSkipIntro = true;
  try { HUD.initLayoutScaling(); } catch {}
  try { HUD.initRain($('rainCanvas')); } catch {}
  initAuthUI();
  const hadSession = localStorage.getItem('jarvis_had_session') === '1';

  if (!Auth.isConfigured()) {
    await sleep(2100);
    hideAuth();
    document.documentElement.classList.remove('intro', 'lock');
    startAppOnce();
    finishBootLoader();
    try { if (!localStorage.getItem('jarvis_storage_mode')) setTimeout(() => window.__jarvisOpenStorage?.(), 350); } catch {}
    return;
  }

  hideAuth();

  const t0 = performance.now();
  // Always let the full loading sequence & progress bar finish (100%) before
  // transitioning to the Login or Home screen — never skip early.
  const MIN_BOOT_MS = 2100;
  let initRes = null;
  let initErr = null;

  const initTask = Auth.init().then((r) => { initRes = r; }).catch((e) => { initErr = e; });
  await Promise.race([initTask, sleep(3200)]);

  // Show destination underneath #introHost BEFORE fading #boot out so there is
  // never a blank or black frame between loading and Login/Home.
  const openLogin = () => {
    showAuthScreen();
    finishBootLoader();
  };

  if (initErr) {
    console.warn('Auth init failed', initErr);
    // Keep a previous session marker so a transient offline boot doesn't
    // strand the user in a forced login screen on next launch.
    openLogin();
    setAuthMsg('Could not reach the login service. Check your internet, then tap LOG IN to retry.');
    Auth.init().then(() => bindAuthListener()).catch(() => {});
    return;
  }

  if (!(initRes && initRes.configured)) {
    hideAuth();
    document.documentElement.classList.remove('intro', 'lock');
    startAppOnce();
    finishBootLoader();
    try { if (!localStorage.getItem('jarvis_storage_mode')) setTimeout(() => window.__jarvisOpenStorage?.(), 350); } catch {}
    return;
  }

  // Bind listener before reading initial auth state so restored sessions are
  // never missed, and wait for Firebase to rehydrate persistence.
  bindAuthListener();
  restoringSession = hadSession;
  let user = Auth.currentUser();
  if (!user) {
    try { user = await Auth.waitForInitialUser(hadSession ? 9000 : 2500); } catch { user = Auth.currentUser(); }
  }
  restoringSession = false;

  let earlySync = null;
  if (user) {
    resetWorkspaceForSwitch(user.uid);
    earlySync = syncCloudToLocal().then(() => { Store.reloadFromStorage(); }).catch(() => {});
  }

  // Wait for both loading bar completion (MIN_BOOT_MS) AND initial cloud sync (if signed in).
  const wait = MIN_BOOT_MS - (performance.now() - t0);
  await Promise.all([
    wait > 0 ? sleep(wait) : Promise.resolve(),
    earlySync ? Promise.race([earlySync, sleep(2200)]) : Promise.resolve(),
  ]);

  // Re-check once more after the minimum boot wait; persistence can finish late.
  if (!user) user = Auth.currentUser() || await Auth.waitForInitialUser(hadSession ? 4000 : 600).catch(() => null);

  if (user) {
    localStorage.setItem('jarvis_had_session', '1');
    _authHandledUser = true;
    hideAuth();
    document.documentElement.classList.remove('intro', 'lock');
    startAppOnce();
    refreshFromStore();
    finishBootLoader();
    // First open: ask where tools should be stored, centred in one box.
    try { if (!localStorage.getItem('jarvis_storage_mode')) setTimeout(() => window.__jarvisOpenStorage?.(), 350); } catch {}
    restoreVaultFromCloud().catch(() => {});
    return;
  }

  if (hadSession) {
    // Do NOT clear the session marker on a transient null. Keep listener bound
    // and wait; only show login after the user explicitly signs out or the
    // auth listener reports a real signed-out state.
    restoringSession = true;
    setTimeout(() => {
      restoringSession = false;
      const u = Auth.currentUser();
      if (u) {
        if (_authHandledUser) return;
        _authHandledUser = true;
        try { localStorage.setItem('jarvis_had_session', '1'); } catch {}
        hideAuth();
        document.documentElement.classList.remove('intro', 'lock');
        startAppOnce();
        refreshFromStore();
        finishBootLoader();
        restoreVaultFromCloud().catch(() => {});
        return;
      }
      if ($('authHost')?.hidden !== false) openLogin();
    }, 4500);
    return;
  }

  openLogin();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
