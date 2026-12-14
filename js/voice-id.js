/**
 * Lightweight on-device speaker check ("voice ID").
 *
 * This is not a cloud biometric service. It builds a voice fingerprint from
 * short audio clips: long-term spectral shape, MFCC statistics and pitch, then
 * compares a new utterance with enrolled fingerprints. It runs in a few
 * milliseconds on the phone and never uploads the voiceprint.
 *
 * Accuracy is deliberately conservative: the purpose is to ignore a random
 * background voice, not to provide bank-grade identity. The setting is off by
 * default and can be disabled at any time.
 */

const FRAME_SEC = 0.025;
const HOP_SEC = 0.010;
const N_MELS = 24;
const N_MFCC = 13;

function b64ToBytes(b64) {
  const clean = String(b64 || '').replace(/^data:[^,]+,/, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Minimal RIFF/WAV reader: 16-bit or 32-bit float PCM, mono or stereo. */
function decodeWav(base64) {
  const bytes = b64ToBytes(base64);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, false) !== 0x52494646) throw new Error('Not a WAV file');
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= dv.byteLength) {
    const id = dv.getUint32(off, false);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 0x666d7420) {
      fmt = {
        audioFormat: dv.getUint16(body, true),
        channels: dv.getUint16(body + 2, true),
        sampleRate: dv.getUint32(body + 4, true),
        bits: dv.getUint16(body + 14, true),
      };
    } else if (id === 0x64617461) {
      data = { start: body, size };
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV has no audio');
  const { channels, sampleRate, bits, audioFormat } = fmt;
  const frames = Math.floor(data.size / (channels * (bits / 8)));
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const p = data.start + (i * channels + c) * (bits / 8);
      if (audioFormat === 3 && bits === 32) sum += dv.getFloat32(p, true);
      else if (bits === 16) sum += dv.getInt16(p, true) / 32768;
      else if (bits === 8) sum += (dv.getUint8(p) - 128) / 128;
      else if (bits === 32) sum += dv.getInt32(p, true) / 2147483648;
    }
    mono[i] = sum / channels;
  }
  return { samples: mono, sampleRate };
}

/* ---------- FFT ---------- */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

function mel(f) { return 2595 * Math.log10(1 + f / 700); }
function imel(m) { return 700 * (Math.pow(10, m / 2595) - 1); }

function makeMelBank(sampleRate, fftSize) {
  const nyq = sampleRate / 2;
  const lo = 70, hi = Math.min(7600, nyq * 0.95);
  const mlo = mel(lo), mhi = mel(hi);
  const points = [];
  for (let i = 0; i < N_MELS + 2; i++) points.push(imel(mlo + (mhi - mlo) * i / (N_MELS + 1)));
  const bins = points.map(f => Math.floor((fftSize + 1) * f / sampleRate));
  const bank = [];
  for (let m = 1; m <= N_MELS; m++) {
    const arr = new Float32Array(fftSize / 2 + 1);
    const l = bins[m - 1], c = bins[m], r = bins[m + 1];
    for (let k = l; k < c; k++) if (k >= 0 && k < arr.length) arr[k] = (k - l) / Math.max(1, c - l);
    for (let k = c; k < r; k++) if (k >= 0 && k < arr.length) arr[k] = (r - k) / Math.max(1, r - c);
    bank.push(arr);
  }
  return bank;
}

function dct13(logMel) {
  const out = new Float32Array(N_MFCC);
  for (let k = 0; k < N_MFCC; k++) {
    let sum = 0;
    for (let n = 0; n < N_MELS; n++) sum += logMel[n] * Math.cos(Math.PI * k * (n + 0.5) / N_MELS);
    out[k] = sum / N_MELS;
  }
  return out;
}

/** Autocorrelation pitch estimate (80–400 Hz). */
function pitchOf(frame, sr) {
  const minLag = Math.floor(sr / 400);
  const maxLag = Math.floor(sr / 80);
  let best = -1, bestLag = 0;
  for (let lag = minLag; lag <= maxLag && lag < frame.length; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < frame.length; i += 2) sum += frame[i] * frame[i + lag];
    if (sum > best) { best = sum; bestLag = lag; }
  }
  return bestLag ? sr / bestLag : 0;
}

/**
 * Extract a compact speaker fingerprint from a WAV clip.
 * Returns null when the clip has too little voiced speech.
 */
export function fingerprintWav(base64) {
  let decoded;
  try { decoded = decodeWav(base64); } catch { return null; }
  const { samples, sampleRate } = decoded;
  if (!samples.length) return null;

  const fftSize = 512;
  const frameLen = Math.max(128, Math.round(sampleRate * FRAME_SEC));
  const hop = Math.max(64, Math.round(sampleRate * HOP_SEC));
  const useLen = Math.min(frameLen, fftSize);
  const bank = makeMelBank(sampleRate, fftSize);
  const hamming = new Float32Array(useLen);
  for (let i = 0; i < useLen; i++) hamming[i] = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (useLen - 1));

  let globalRms = 0, frames = 0;
  for (let start = 0; start + useLen <= samples.length; start += hop) {
    let e = 0;
    for (let i = 0; i < useLen; i++) e += samples[start + i] * samples[start + i];
    globalRms += Math.sqrt(e / useLen);
    frames++;
  }
  if (!frames) return null;
  globalRms /= frames;
  const rmsGate = Math.max(0.004, globalRms * 0.45);

  const ltas = new Float32Array(N_MELS);
  const mfccs = [];
  const pitches = [];
  let centroids = 0, rolls = 0, zcrs = 0, voiced = 0, rmsSum = 0;

  for (let start = 0; start + useLen <= samples.length; start += hop) {
    const frame = new Float32Array(fftSize);
    let rms = 0, zc = 0;
    for (let i = 0; i < useLen; i++) {
      const s = samples[start + i];
      frame[i] = s * hamming[i];
      rms += s * s;
      if (i && ((s >= 0) !== (samples[start + i - 1] >= 0))) zc++;
    }
    rms = Math.sqrt(rms / useLen);
    if (rms < rmsGate) continue;

    // pre-emphasis for the pitch tracker
    const pre = new Float32Array(useLen);
    for (let i = 1; i < useLen; i++) pre[i] = samples[start + i] - 0.97 * samples[start + i - 1];
    const p = pitchOf(pre, sampleRate);
    if (p >= 80 && p <= 400) pitches.push(p);

    const re = frame.slice();
    const im = new Float32Array(fftSize);
    fft(re, im);
    const power = new Float32Array(fftSize / 2 + 1);
    let total = 0, weighted = 0;
    for (let k = 0; k <= fftSize / 2; k++) {
      const v = re[k] * re[k] + im[k] * im[k];
      power[k] = v;
      total += v;
      weighted += v * (k * sampleRate / fftSize);
    }
    if (total < 1e-9) continue;

    const logMel = new Float32Array(N_MELS);
    for (let m = 0; m < N_MELS; m++) {
      let sum = 0;
      const filt = bank[m];
      for (let k = 0; k < filt.length; k++) sum += power[k] * filt[k];
      logMel[m] = Math.log(Math.max(1e-10, sum));
      ltas[m] += logMel[m];
    }
    mfccs.push(dct13(logMel));
    centroids += weighted / total / (sampleRate / 2);
    let acc = 0, roll = 0;
    for (let k = 0; k <= fftSize / 2; k++) { acc += power[k]; if (acc >= total * 0.85) { roll = k * sampleRate / fftSize / (sampleRate / 2); break; } }
    rolls += roll;
    zcrs += zc / useLen;
    rmsSum += rms;
    voiced++;
  }

  if (voiced < 10) return null;

  const meanLtas = new Float32Array(N_MELS);
  for (let m = 0; m < N_MELS; m++) meanLtas[m] = ltas[m] / voiced;
  // Normalise the spectral shape so recording volume does not change it.
  const ltasMean = meanLtas.reduce((a, b) => a + b, 0) / N_MELS;
  for (let m = 0; m < N_MELS; m++) meanLtas[m] -= ltasMean;

  const meanMfcc = new Float32Array(N_MFCC);
  const stdMfcc = new Float32Array(N_MFCC);
  for (let k = 0; k < N_MFCC; k++) {
    let mu = 0;
    for (const f of mfccs) mu += f[k];
    mu /= mfccs.length;
    let sd = 0;
    for (const f of mfccs) sd += (f[k] - mu) * (f[k] - mu);
    meanMfcc[k] = mu;
    stdMfcc[k] = Math.sqrt(sd / mfccs.length);
  }

  const pitchSorted = pitches.length ? [...pitches].sort((a, b) => a - b) : [0];
  const pitchMed = pitchSorted[Math.floor(pitchSorted.length / 2)];
  const pitchStd = pitches.length
    ? Math.sqrt(pitches.reduce((a, b) => a + (b - pitchMed) ** 2, 0) / pitches.length)
    : 0;

  const vec = [];
  // shape of the long-term spectrum (volume-normalised)
  for (let m = 0; m < N_MELS; m++) vec.push(meanLtas[m]);
  // MFCC mean without c0 (energy), then spread
  for (let k = 1; k < N_MFCC; k++) vec.push(meanMfcc[k]);
  for (let k = 1; k < N_MFCC; k++) vec.push(stdMfcc[k]);
  vec.push(centroids / voiced, rolls / voiced, zcrs / voiced, Math.log(1 + rmsSum / voiced));
  return {
    vec: vec.map(v => Math.round(v * 10000) / 10000),
    pitch: Math.round(pitchMed * 10) / 10,
    pitchStd: Math.round(pitchStd * 10) / 10,
    seconds: Math.round(samples.length / sampleRate * 10) / 10,
  };
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

function pitchScore(p1, p2) {
  if (!p1 || !p2) return 0.5;
  const rel = Math.abs(p1 - p2) / Math.max(p1, p2);
  return Math.max(0, 1 - rel * 3);
}

export function comparePrints(enrolled, live) {
  if (!enrolled?.vec || !live?.vec) return 0;
  // The first 24 values are the spectral shape, the next 24 are MFCC
  // statistics; compare them separately so neither dominates.
  const shape = cosine(enrolled.vec.slice(0, N_MELS), live.vec.slice(0, N_MELS));
  const mfcc = cosine(enrolled.vec.slice(N_MELS, N_MELS + (N_MFCC - 1) * 2),
    live.vec.slice(N_MELS, N_MELS + (N_MFCC - 1) * 2));
  const pitch = pitchScore(enrolled.pitch, live.pitch);
  // Shape + timbre dominate; pitch is a tie-breaker.
  return Math.max(0, Math.min(1, shape * 0.45 + mfcc * 0.35 + pitch * 0.20));
}

/**
 * Verify a WAV clip against the enrolled profiles.
 * Returns { ok, best, score, reason }.
 */
export function verifyWav(base64, profiles, opts = {}) {
  const list = Array.isArray(profiles) ? profiles : [];
  if (!list.length) return { ok: true, best: null, score: 0, reason: 'no-profiles' };
  const live = fingerprintWav(base64);
  if (!live) return { ok: false, best: null, score: 0, reason: 'too-short' };
  const threshold = Number(opts.threshold) || 0.86;
  let best = null, bestScore = -1;
  for (const p of list) {
    const s = comparePrints(p, live);
    if (s > bestScore) { bestScore = s; best = p; }
  }
  const outside = !!opts.outside;
  const ok = bestScore >= threshold && (!outside || !best || best.rank === 0);
  return { ok, best, score: bestScore, threshold, reason: ok ? 'match' : (bestScore >= threshold ? 'not-owner' : 'unknown-voice') };
}

export function addProfile(profiles, base64, name, rank = 0) {
  const print = fingerprintWav(base64);
  if (!print) return { ok: false, error: 'too-short', profiles };
  const entry = {
    id: 'vp_' + Date.now().toString(36),
    name: String(name || 'Voice').slice(0, 24),
    rank: Math.max(0, Math.min(9, Number(rank) || 0)),
    createdAt: Date.now(),
    vec: print.vec,
    pitch: print.pitch,
    pitchStd: print.pitchStd,
  };
  return { ok: true, entry, profiles: [...profiles, entry] };
}

export const VoiceID = {
  fingerprintWav,
  verifyWav,
  addProfile,
  comparePrints,
};
