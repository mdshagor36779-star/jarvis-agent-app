/**
 * Main UI & Controller for JARVIS AI Agent App.
 */

import {
  Store, CORE_MODELS, LIVE_MODELS, TTS_MODELS, VOICE_PERSONAS, AGENT_MODES
} from './store.js?v=2026-12-12-8';
import { AudioEngine } from './audio.js?v=2026-12-12-8';
import { GeminiLiveSession } from './gemini-live.js?v=2026-12-12-8';
import { LiveTts } from './live-tts.js?v=2026-12-12-8';
import {
  runAgentTurn, GeminiTTS, transcribeWithGemini, testGeminiConnection, friendlyApiError, cleanApiKey
} from './gemini-engine.js?v=2026-12-12-8';
import { HUD } from './hud.js?v=2026-12-12-8';
import { Auth } from './auth.js?v=2026-12-12-8';

const $ = (id) => document.getElementById(id);

let liveSession = null;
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
    return `<div class="msg-row ${m.role}" data-id="${m.id}">
      <div class="bub">
        <div class="who"><span>${who}</span><span>${formatTime(m.ts)}</span></div>
        ${toolsHtml}
        <div class="txt">${escapeHtml(m.text)}</div>
        <div class="bub-foot">
          ${speakBtn}
          ${retryBtn}
        </div>
      </div>
    </div>`;
  }).join('');

  if (isChatBusy) {
    const typing = document.createElement('div');
    typing.className = 'msg-row assistant';
    typing.id = 'typingRow';
    typing.innerHTML = '<div class="bub"><div class="typing-dots"><i></i><i></i><i></i></div></div>';
    listEl.appendChild(typing);
  }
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

  try {
    const result = await runAgentTurn(text, {
      signal: currentAbortCtrl.signal,
      onLog: (line, lvl) => HUD.log(line, lvl),
      onTimerDone: handleTimerDone,
      onTextDelta: (partial) => {
        Store.updateMessage(assistantMsg.id, { text: partial });
        const row = $('msgList')?.querySelector(`[data-id="${assistantMsg.id}"] .txt`);
        if (row) {
          row.textContent = partial;
          $('msgList').scrollTop = $('msgList').scrollHeight;
        }
        // Hide thinking dots once real text starts streaming.
        const dots = $('typingRow');
        if (dots && partial && partial.trim()) dots.style.display = 'none';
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
    });

    Store.updateMessage(assistantMsg.id, { text: result.text, tools: result.tools });
    isChatBusy = false;
    currentAbortCtrl = null;
    renderChatMessages();
    updateChatHeaderControls();
    setChatStatus(AudioEngine.isPlaying() ? 'speaking' : 'ready');
    HUD.log('[OK] AI RESPONSE COMPLETE', 'ok');
  } catch (err) {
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
      if ((heard && silentFor > 1600 && total > 1200) || (!heard && total > 7000) || total > 25000) {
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

async function startLiveVoiceCall() {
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
  openPane('voiceView');
  if ($('voiceCaptions')) $('voiceCaptions').innerHTML = '';
  if ($('voiceAlert')) { $('voiceAlert').hidden = true; $('voiceAlert').textContent = ''; }
  if ($('voiceModelBadge')) $('voiceModelBadge').textContent = s.liveModel.toUpperCase();
  if ($('voiceStateLbl')) $('voiceStateLbl').textContent = 'REQUESTING MICROPHONE…';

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
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1800)),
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

async function runApiTest() {
  if (!Store.getSettings().apiKey) {
    apiTestBanner = { msg: 'Set the API key first, then SAVE.', cls: 'bad' };
    paintApiStatus();
    return;
  }
  apiTestBanner = { msg: 'Checking Gemini API…', cls: '' };
  paintApiStatus();
  const t0 = performance.now();
  try {
    const res = await testGeminiConnection();
    const ms = Math.round(performance.now() - t0);
    apiTestBanner = { msg: `Connected ✓ ${res.model} · ${res.engine} · ${ms}ms`, cls: 'ok' };
    HUD.log(`[SYS] API CONNECTED (${res.model} · ${res.engine} · ${ms}ms)`, 'ok');
    toast(`API connected · ${res.model}`, 4000);
  } catch (err) {
    const errMsg = friendlyApiError(err);
    apiTestBanner = { msg: errMsg, cls: 'bad' };
    HUD.log(`[ERR ${err?.status || 'API'}] ${errMsg}`, 'err');
    toast(errMsg, 6500);
  }
  paintApiStatus();
}

function renderSettings() {
  const s = Store.getSettings();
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

  const langBtns = [
    ['bn', 'Bangla'], ['en', 'English'], ['auto', 'Auto']
  ].map(([k, lbl]) =>
    `<button type="button" data-lang="${k}" aria-pressed="${s.lang === k}">${lbl}</button>`
  ).join('');

  const selectedVoice = (s.voicePersona === 'myraa') ? 'MYRAA' : 'JARVIS';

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
          </div>
        </div>
        <div class="sr">
          <div><b>Gemini STT Model</b><small>Speech-to-text for chat mic</small></div>
          <select class="sel" id="setStt">
            <option value="gemini-3.5-transcribe" ${s.sttModel === 'gemini-3.5-transcribe' ? 'selected' : ''}>gemini-3.5-transcribe</option>
            <option value="gemini-3.5-flash-lite" ${s.sttModel === 'gemini-3.5-flash-lite' ? 'selected' : ''}>gemini-3.5-flash-lite</option>
          </select>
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

function authErrorText(e) {
  const raw = String((e && (e.message || e.code)) || e || '');
  const m = raw.match(/\(auth\/([^)]+)\)/);
  const code = (e && e.code) || (m ? 'auth/' + m[1] : '');
  const map = {
    'auth/invalid-credential': 'Wrong email or password. Please try again.',
    'auth/invalid-login-credentials': 'Wrong email or password. Please try again.',
    'auth/wrong-password': 'Wrong password. Please try again.',
    'auth/user-not-found': 'No account found with this email.',
    'auth/invalid-email': 'That email address is not valid. Check it and try again.',
    'auth/email-already-in-use': 'This email already has an account. Log in instead.',
    'auth/weak-password': 'Password is too weak — use at least 6 characters.',
    'auth/network-request-failed': 'Network error. Check your internet connection and try again.',
    'auth/too-many-requests': 'Too many attempts. Wait a minute, then try again.',
    'auth/operation-not-allowed': 'Email/Password login is disabled in Firebase Console → Authentication → Sign-in method.',
    'auth/invalid-api-key': 'Firebase API key is invalid. Check js/firebase-config.js.',
    'auth/unauthorized-domain': 'This domain is not authorized in Firebase Authentication settings.',
    'auth/app-not-authorized': 'This domain is not authorized in Firebase Authentication settings.',
    'auth/internal-error': 'Login service error. Try again in a moment.',
    'auth/missing-password': 'Enter your password.'
  };
  if (map[code]) return map[code];
  const cleaned = raw.replace('Firebase: ', '').replace(/\(auth\/.*\)\.?/g, '').trim();
  return cleaned || 'Could not log in. Please try again.';
}

function validateAuthInput(identifier, password) {
  if (!identifier) return authMethod === 'phone' ? 'Enter your mobile number.' : 'Enter your Gmail address.';
  if (authMethod === 'gmail' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(identifier)) {
    return 'Enter a valid Gmail address (like you@gmail.com).';
  }
  if (authMethod === 'phone' && String(identifier).replace(/\D/g, '').length < 10) {
    return 'Enter a valid mobile number with country/area code.';
  }
  if (!password) return 'Enter your password.';
  if ((authMode === 'signup' || authMode === 'login') && password.length < 6) {
    return 'Password must be at least 6 characters.';
  }
  return '';
}

function showAuth() { const h=$('authHost'); if(h) h.hidden=false; }
function hideAuth() { const h=$('authHost'); if(h) h.hidden=true; setAuthMsg(''); }

function showAuthScreen() {
  document.documentElement.classList.remove('lock', 'intro');
  const mainApp = document.querySelector('main.app');
  if (mainApp) mainApp.removeAttribute('inert');
  showAuth();
}

function finishBootLoader() {
  const introHost = $('introHost');
  if (!introHost) return;
  const bootEl = $('boot');
  if (bootEl) bootEl.classList.add('out');
  setTimeout(() => {
    introHost.remove();
    document.documentElement.classList.remove('intro');
  }, 380);
}


async function syncCloudToLocal() {
  try {
    // Cloud must never block the app: if Firestore is slow/unreachable, move on.
    const data = await Promise.race([
      Auth.loadUserData(),
      new Promise((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);
    if (!data) return;
    // Restore settings/messages if present (do not overwrite api key with empty)
    if (data.settings && typeof data.settings === 'object') {
      const cur = Store.getSettings();
      Store.updateSettings({ ...data.settings, apiKey: data.settings.apiKey || cur.apiKey });
    }
    if (Array.isArray(data.sessions) && data.sessions.length) {
      localStorage.setItem('jarvis_agent_v2_sessions', JSON.stringify(data.sessions));
    }
    if (data.activeSessionId) localStorage.setItem('jarvis_agent_v2_activeSessionId', JSON.stringify(data.activeSessionId));
    if (Array.isArray(data.memories)) localStorage.setItem('jarvis_agent_v2_memories', JSON.stringify(data.memories));
    if (Array.isArray(data.tasks)) localStorage.setItem('jarvis_agent_v2_tasks', JSON.stringify(data.tasks));
  } catch (e) {
    console.warn('cloud load failed', e);
  }
}
let cloudSaveTimer = null;
function scheduleCloudSave() {
  if (!Auth.currentUser()) return;
  clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(async () => {
    try {
      const sessions = JSON.parse(localStorage.getItem('jarvis_agent_v2_sessions') || '[]');
      const activeSessionId = JSON.parse(localStorage.getItem('jarvis_agent_v2_activeSessionId') || 'null');
      const memories = JSON.parse(localStorage.getItem('jarvis_agent_v2_memories') || '[]');
      const tasks = JSON.parse(localStorage.getItem('jarvis_agent_v2_tasks') || '[]');
      await Auth.saveUserData({ settings: Store.getSettings(), sessions, activeSessionId, memories, tasks });
    } catch (e) { console.warn('cloud save failed', e); }
  }, 1500);
}

async function handleAuthSubmit() {
  if ($('btnAuthSubmit')?.classList.contains('busy')) return;
  const identifier = $('authId').value.trim();
  const password = $('authPass').value;
  const invalid = validateAuthInput(identifier, password);
  if (invalid) { setAuthMsg(invalid); return; }

  setAuthBusy(true, authMode === 'login' ? 'LOGGING IN…' : 'CREATING…');
  setAuthMsg(authMode === 'login' ? 'Signing in…' : 'Creating your account…', true);
  try {
    if (!Auth.ready) await Auth.init();
    if (authMode === 'login') {
      // First-time users are signed up automatically with the same details,
      // so a missing account can never block the login.
      await Auth.signInOrCreate({ method: authMethod, identifier, password });
    } else {
      await Auth.signUp({ method: authMethod, identifier, password });
    }
    setAuthMsg('Signed in. Loading your workspace…', true);
    // onAuthStateChanged takes over from here.
  } catch (e) {
    setAuthMsg(authErrorText(e));
    setAuthBusy(false);
  }
}

function initAuthUI() {
  document.querySelectorAll('[data-auth-tab]').forEach(b => b.addEventListener('click', () => {
    authMethod = b.dataset.authTab;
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
  updateAuthUI();
}

function init() {
  HUD.initLayoutScaling();
  HUD.initRain($('rainCanvas'));
  HUD.initTelemetry();
  HUD.initBootAndLock(() => {
    HUD.log('CORE ONLINE · ' + Store.getSettings().coreModel.toUpperCase(), 'ok');
    HUD.log('VOICE ENGINE · ' + Store.getSettings().liveModel.toUpperCase(), 'ok');
    if (!Store.getSettings().apiKey) {
      HUD.log('TAP GEAR ICON TO ADD GEMINI API KEY', 'warn');
    }
  });

  renderModes();
  renderExecLog();
  renderChatMessages();
  updateChatHeaderControls();
  updateTasksBadge();
  renderSettings();
  setChatStatus(Store.getSettings().apiKey ? 'ready' : 'unavailable');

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
    HUD.log('[ERR TTS] ' + msg, 'err');
    toast(msg, 7000);
  };
  GeminiTTS.onQuota = () => {
    HUD.log('[SYS] GEMINI TTS QUOTA REACHED — REALTIME VOICE', 'warn');
    toast('Gemini TTS daily limit reached. Switching to realtime voice.', 6000);
  };
  // Chat voice falls back to the realtime voice model (same voice) when the
  // Gemini TTS endpoint is out of free quota.
  GeminiTTS.liveSpeak = (text) => LiveTts.speak(text);

  Store.subscribe((topic) => {
    if (topic === 'settings') {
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
      AudioEngine.interruptPlayback();
      HUD.log('[CMD] VOICE STOPPED', 'warn');
      toast('Voice stopped.');
      return true;
    }
    if (low === 'voice on') {
      Store.updateSettings({ autoSpeak: true });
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

  // HUD top & dock buttons
  $('btnOpenChat')?.addEventListener('click', () => openPane('chatView'));
  $('btnOpenSettings')?.addEventListener('click', () => openPane('setView'));
  $('btnOpenDrawerHud')?.addEventListener('click', () => { renderDrawer(); openPane('drawerView'); });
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
    if (cur) GeminiTTS.stop();
  });
  $('btnStopVoice')?.addEventListener('click', () => GeminiTTS.stop());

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
    const SW_BUILD = '2026-12-12-netonly-8';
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
    const voiceBtn = t.closest('[data-voice]');
    if (voiceBtn) {
      const v = voiceBtn.dataset.voice;
      if (v === 'MYRAA') {
        Store.updateSettings({ voicePersona: 'myraa', ttsVoice: 'Kore' });
        toast('MYRAA (Female) voice selected.');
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
    const lang = t.closest('[data-lang]')?.dataset.lang;
    if (lang) { Store.updateSettings({ lang }); return; }
    const tg = t.closest('[data-tg]')?.dataset.tg;
    if (tg) { Store.updateSettings({ [tg]: !Store.getSettings()[tg] }); return; }
  });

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
  } catch (e) { console.warn('refresh failed', e); }
}

async function enterAppFromCloud() {
  window.__jarvisSkipIntro = true;
  window.__jarvisSkipLock = true;
  hideAuth();
  startAppOnce();
  // Restore the cloud workspace in the background, then refresh the UI.
  try {
    await syncCloudToLocal();
    Store.reloadFromStorage();
    refreshFromStore();
  } catch (e) { console.warn(e); }
}

let _authHandledUser = false;

function handleAuthUser(user) {
  if (user) {
    // Token refreshes also fire this; one entry per sign-in is enough.
    if (_authHandledUser) return;
    _authHandledUser = true;
    enterAppFromCloud();
  } else {
    _authHandledUser = false;
    sessionStorage.removeItem('jarvis_auth_synced');
    const passEl = $('authPass');
    if (passEl) passEl.value = '';
    authMode = 'login';
    updateAuthUI();
    showAuthScreen();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  initAuthUI();

  if (!Auth.isConfigured()) {
    hideAuth();
    startAppOnce();
    return;
  }

  // The loading screen is consumed here, so it must not replay after login.
  window.__jarvisSkipIntro = true;
  window.__jarvisSkipLock = true;
  hideAuth();

  const t0 = performance.now();
  const MIN_BOOT_MS = 2000;
  let initRes = null;
  let initErr = null;

  const initTask = Auth.init().then((r) => { initRes = r; }).catch((e) => { initErr = e; });
  await Promise.race([initTask, sleep(8000)]);

  // Let the loading animation play even on a fast connection.
  const wait = MIN_BOOT_MS - (performance.now() - t0);
  if (wait > 0) await sleep(wait);

  // Loading finished: close the loader, then show the login card or the app.
  const openLogin = () => {
    finishBootLoader();
    setTimeout(showAuthScreen, 130);
  };

  if (initErr) {
    console.warn('Auth init failed', initErr);
    openLogin();
    setAuthMsg('Could not reach the login service. Check your internet, then tap LOG IN to retry.');
    return;
  }

  if (!(initRes && initRes.configured)) {
    finishBootLoader();
    setTimeout(() => { hideAuth(); startAppOnce(); }, 130);
    return;
  }

  const user = Auth.currentUser();
  if (user) {
    // Enter the app right away; the cloud workspace loads in the background.
    _authHandledUser = true;
    finishBootLoader();
    setTimeout(() => {
      window.__jarvisSkipIntro = true;
      window.__jarvisSkipLock = true;
      hideAuth();
      startAppOnce();
      Auth.onChange(handleAuthUser);
      syncCloudToLocal()
        .then(() => { Store.reloadFromStorage(); refreshFromStore(); })
        .catch(() => {});
    }, 130);
    return;
  }

  openLogin();
  if (initRes.configured) Auth.onChange(handleAuthUser);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
