/**
 * Web Audio Engine for JARVIS:
 * - Seamless 24kHz Int16 PCM playback queue with instant barge-in interrupt
 * - Real-time 16kHz Int16 PCM mic capture (AudioWorklet + ScriptProcessor fallback)
 * - 16kHz WAV clip capture for Gemini STT
 * - Live input/output amplitude meters for HUD visualizer
 */

let playCtx = null;
let nextPlayTime = 0;
let activeSources = new Set();
let pendingDecodes = 0;
let outAnalyser = null;
let outData = null;

let micStream = null;
let preparedMic = null;
let micCtx = null;
let micSource = null;
let micNode = null;
let micSink = null;
let micMuted = false;
let micAmp = 0;
let workletUrl = null;

const onIdleCallbacks = new Set();

function micErrorMessage(err) {
  const name = err && err.name ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'MIC_DENIED: Microphone permission was denied. Allow microphone for this site/app, then try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'NO_MIC: No microphone was found on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'MIC_BUSY: Microphone is being used by another app. Close it and try again.';
  }
  if (!window.isSecureContext) {
    return 'INSECURE: Microphone works only on a secure (HTTPS) page.';
  }
  return 'MIC_ERROR: Could not start the microphone. ' + (err && err.message ? err.message : name || 'unknown error');
}

function ensurePlayContext() {
  if (!playCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    // Use the device's own rate: Web Audio resamples the 24 kHz Live PCM
    // buffers cleanly. Forcing 24 kHz silently fails on some Android builds.
    try {
      playCtx = new AC();
    } catch {
      playCtx = new AC({ sampleRate: 24000 });
    }
    outAnalyser = playCtx.createAnalyser();
    outAnalyser.fftSize = 256;
    outData = new Uint8Array(outAnalyser.frequencyBinCount);
    outAnalyser.connect(playCtx.destination);
  }
  if (playCtx.state === 'suspended') {
    playCtx.resume().catch(() => {});
  }
  return playCtx;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function downsampleTo16k(float32, inputRate) {
  if (inputRate === 16000) {
    const out = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return out;
  }
  const ratio = inputRate / 16000;
  const newLen = Math.max(1, Math.round(float32.length / ratio));
  const out = new Int16Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += float32[j];
      count++;
    }
    const avg = count ? sum / count : float32[Math.min(start, float32.length - 1)] || 0;
    const s = Math.max(-1, Math.min(1, avg));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return out;
}

function encodeWav16k(int16Samples) {
  const dataLen = int16Samples.length * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // Mono
  v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, dataLen, true);
  new Uint8Array(buf, 44).set(new Uint8Array(int16Samples.buffer, int16Samples.byteOffset, dataLen));
  return new Uint8Array(buf);
}

function manualDecodeWav(bytes) {
  const ctx = ensurePlayContext();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.byteLength < 44) return null;
  // Parse fmt chunk
  let offset = 12;
  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= dv.byteLength) {
    const id = String.fromCharCode(dv.getUint8(offset), dv.getUint8(offset + 1), dv.getUint8(offset + 2), dv.getUint8(offset + 3));
    const size = dv.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    if (id === 'fmt ') {
      audioFormat = dv.getUint16(chunkStart, true);
      numChannels = dv.getUint16(chunkStart + 2, true) || 1;
      sampleRate = dv.getUint32(chunkStart + 4, true) || 24000;
      bitsPerSample = dv.getUint16(chunkStart + 14, true) || 16;
    } else if (id === 'data') {
      dataOffset = chunkStart;
      dataSize = size;
      break;
    }
    offset = chunkStart + size + (size % 2);
  }
  if (dataOffset < 0 || dataSize <= 0) return null;
  const bytesPerSample = bitsPerSample / 8;
  const frameCount = Math.floor(dataSize / (bytesPerSample * numChannels));
  if (frameCount <= 0) return null;
  const audioBuf = ctx.createBuffer(numChannels, frameCount, sampleRate);
  for (let ch = 0; ch < numChannels; ch++) {
    const channel = audioBuf.getChannelData(ch);
    for (let i = 0; i < frameCount; i++) {
      const idx = dataOffset + (i * numChannels + ch) * bytesPerSample;
      if (idx + bytesPerSample > dv.byteLength) break;
      if (audioFormat === 1 && bitsPerSample === 16) {
        channel[i] = dv.getInt16(idx, true) / 32768;
      } else if (audioFormat === 1 && bitsPerSample === 8) {
        channel[i] = (dv.getUint8(idx) - 128) / 128;
      } else if (audioFormat === 3 && bitsPerSample === 32) {
        channel[i] = dv.getFloat32(idx, true);
      } else {
        // best-effort 16-bit
        channel[i] = dv.getInt16(idx, true) / 32768;
      }
    }
  }
  return audioBuf;
}

const WORKLET_CODE = `
class JarvisMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = [];
    this._len = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    this._buf.push(new Float32Array(ch));
    this._len += ch.length;
    if (this._len >= 1920) {
      const merged = new Float32Array(this._len);
      let off = 0;
      for (const b of this._buf) { merged.set(b, off); off += b.length; }
      this.port.postMessage(merged, [merged.buffer]);
      this._buf = [];
      this._len = 0;
    }
    return true;
  }
}
registerProcessor('jarvis-mic-processor', JarvisMicProcessor);
`;

export const AudioEngine = {
  async unlock() {
    const ctx = ensurePlayContext();
    if (ctx && ctx.state === 'suspended') {
      try { await ctx.resume(); } catch {}
    }
  },

  isPlaying() {
    return activeSources.size > 0 || pendingDecodes > 0;
  },

  onPlaybackIdle(fn) {
    onIdleCallbacks.add(fn);
    return () => onIdleCallbacks.delete(fn);
  },

  enqueuePcmBase64(b64, sampleRate = 24000, onSchedule = null) {
    if (!b64) return;
    const ctx = ensurePlayContext();
    const bytes = base64ToBytes(b64);
    if (!bytes.byteLength) return;

    // Gemini TTS may return WAV (RIFF) or raw 16-bit PCM. Detect WAV.
    const isWav = bytes.length > 12 &&
      bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 && // RIFF
      bytes[8] === 87 && bytes[9] === 65 && bytes[10] === 86 && bytes[11] === 69;  // WAVE

    const scheduleBuffer = (audioBuf) => {
      if (!audioBuf || !audioBuf.duration) return;
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      const gain = ctx.createGain();
      src.connect(gain);
      gain.connect(outAnalyser);

      const now = ctx.currentTime;
      if (nextPlayTime < now + 0.015) {
        nextPlayTime = now + 0.025;
      }
      const startAt = nextPlayTime;
      const endAt = startAt + audioBuf.duration;
      const delayMs = Math.max(0, (startAt - now) * 1000);
      const durationMs = audioBuf.duration * 1000;
      const fade = Math.min(0.02, audioBuf.duration / 4);
      gain.gain.setValueAtTime(0.0001, startAt);
      gain.gain.linearRampToValueAtTime(1, startAt + fade);
      gain.gain.setValueAtTime(1, Math.max(startAt + fade, endAt - fade));
      gain.gain.linearRampToValueAtTime(0.0001, endAt);
      nextPlayTime = endAt;

      activeSources.add(src);
      src.onended = () => {
        activeSources.delete(src);
        if (activeSources.size === 0) {
          try { nextPlayTime = (playCtx ? playCtx.currentTime : 0); } catch {}
          onIdleCallbacks.forEach(fn => { try { fn(); } catch { /* ignore */ } });
        }
      };
      src.start(startAt);
      try { src.stop(endAt + 0.04); } catch { /* ignore */ }
      if (typeof onSchedule === 'function') {
        try { onSchedule({ delayMs, durationMs }); } catch { /* ignore */ }
      }
    };

    if (isWav) {
      // Decode WAV/encoded audio properly (async).
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      pendingDecodes++;
      const done = () => { pendingDecodes = Math.max(0, pendingDecodes - 1); if (activeSources.size === 0 && pendingDecodes === 0) { try { nextPlayTime = (playCtx ? playCtx.currentTime : 0); } catch {} onIdleCallbacks.forEach(fn => { try { fn(); } catch { /* ignore */ } }); } };
      const p = ctx.decodeAudioData(copy);
      p.then((buf) => { scheduleBuffer(buf); done(); }).catch(() => {
        // Fallback: try to parse WAV PCM manually
        try {
          const buf = manualDecodeWav(bytes);
          if (buf) scheduleBuffer(buf);
        } catch {}
        done();
      });
      return;
    }

    // Raw 16-bit LE PCM
    const sampleCount = Math.floor(bytes.byteLength / 2);
    if (!sampleCount) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    const audioBuf = ctx.createBuffer(1, sampleCount, sampleRate);
    const channel = audioBuf.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }
    scheduleBuffer(audioBuf);
  },

  interruptPlayback() {
    activeSources.forEach(src => {
      try { src.stop(0); } catch { /* ignore */ }
      try { src.disconnect(); } catch { /* ignore */ }
    });
    activeSources.clear();
    if (playCtx) {
      nextPlayTime = playCtx.currentTime;
    }
    onIdleCallbacks.forEach(fn => {
      try { fn(); } catch { /* ignore */ }
    });
  },

  getOutputAmplitude() {
    if (!outAnalyser || !outData || activeSources.size === 0) return 0;
    outAnalyser.getByteTimeDomainData(outData);
    let sum = 0;
    for (let i = 0; i < outData.length; i++) {
      const v = (outData[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / outData.length) * 3.5);
  },

  getMicAmplitude() {
    return micMuted ? 0 : micAmp;
  },

  isMicActive() {
    return !!micStream;
  },

  setMicMuted(muted) {
    micMuted = !!muted;
    if (micStream) {
      micStream.getAudioTracks().forEach(t => { t.enabled = !micMuted; });
    }
  },

  isMicMuted() {
    return micMuted;
  },

  async prepareMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('INSECURE: Microphone API is unavailable here. Open the app over HTTPS.');
    }
    if (micStream) return;
    if (preparedMic && preparedMic.getAudioTracks().some(t => t.readyState === 'live')) return;
    this.cancelPreparedMic();
    try {
      preparedMic = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      });
    } catch (err) {
      preparedMic = null;
      throw new Error(micErrorMessage(err));
    }
  },

  cancelPreparedMic() {
    if (preparedMic) {
      preparedMic.getTracks().forEach(t => { try { t.stop(); } catch { /* ignore */ } });
      preparedMic = null;
    }
  },

  async startMicStream(onChunkBase64) {
    // Hand the already-granted stream over before stopMicStream() clears it.
    const pre = preparedMic;
    preparedMic = null;
    await this.stopMicStream();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('INSECURE: Microphone API is unavailable here. Open the app over HTTPS.');
    }
    micMuted = false;
    if (pre) {
      micStream = pre;
    } else {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          }
        });
      } catch (err) {
        micStream = null;
        throw new Error(micErrorMessage(err));
      }
    }

    const AC = window.AudioContext || window.webkitAudioContext;
    micCtx = new AC();
    if (micCtx.state === 'suspended') await micCtx.resume();
    micSource = micCtx.createMediaStreamSource(micStream);

    const handleFloat = (float32) => {
      let sum = 0;
      for (let i = 0; i < float32.length; i++) sum += float32[i] * float32[i];
      micAmp = Math.min(1, Math.sqrt(sum / float32.length) * 5);
      if (micMuted) return;
      const pcm16 = downsampleTo16k(float32, micCtx.sampleRate);
      const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
      onChunkBase64(bytesToBase64(bytes), pcm16);
    };

    if (micCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        if (!workletUrl) {
          workletUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
        }
        await micCtx.audioWorklet.addModule(workletUrl);
        micNode = new AudioWorkletNode(micCtx, 'jarvis-mic-processor');
        micNode.port.onmessage = (e) => handleFloat(e.data);
        micSource.connect(micNode);
        // Keep the worklet in the rendering graph (zero gain = silent).
        micSink = micCtx.createGain();
        micSink.gain.value = 0;
        micNode.connect(micSink);
        micSink.connect(micCtx.destination);
        return;
      } catch {
        // fallback to ScriptProcessorNode below
      }
    }

    const proc = micCtx.createScriptProcessor(2048, 1, 1);
    micSink = micCtx.createGain();
    micSink.gain.value = 0;
    proc.onaudioprocess = (e) => {
      handleFloat(e.inputBuffer.getChannelData(0));
    };
    micSource.connect(proc);
    proc.connect(micSink);
    micSink.connect(micCtx.destination);
    micNode = proc;
  },

  async stopMicStream() {
    micAmp = 0;
    this.cancelPreparedMic();
    if (micSink) {
      try { micSink.disconnect(); } catch { /* ignore */ }
      micSink = null;
    }
    if (micNode) {
      try { micNode.disconnect(); } catch { /* ignore */ }
      if (micNode.port) micNode.port.onmessage = null;
      if (micNode.onaudioprocess) micNode.onaudioprocess = null;
      micNode = null;
    }
    if (micSource) {
      try { micSource.disconnect(); } catch { /* ignore */ }
      micSource = null;
    }
    if (micStream) {
      micStream.getTracks().forEach(t => { try { t.stop(); } catch { /* ignore */ } });
      micStream = null;
    }
    if (micCtx) {
      try { await micCtx.close(); } catch { /* ignore */ }
      micCtx = null;
    }
  },

  async startWavRecorder() {
    const chunks = [];
    let totalLen = 0;
    await this.startMicStream((_b64, pcm16) => {
      chunks.push(pcm16);
      totalLen += pcm16.length;
    });
    return {
      async stop() {
        await AudioEngine.stopMicStream();
        const merged = new Int16Array(totalLen);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.length;
        }
        const wavBytes = encodeWav16k(merged);
        return {
          base64: bytesToBase64(wavBytes),
          mimeType: 'audio/wav',
          durationSec: +(totalLen / 16000).toFixed(2),
        };
      }
    };
  },

  playChime(freq = 660, dur = 0.08, enabled = true) {
    if (!enabled) return;
    try {
      const ctx = ensurePlayContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + dur);
    } catch { /* ignore */ }
  }
};
