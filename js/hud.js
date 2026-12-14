/**
 * HUD Controller:
 * - Responsive scale & viewport fit
 * - Binary rain canvas
 * - Boot Intro & Clock-Passcode Lock screen
 * - Live Telemetry (Clock, Battery, Network, Weather/Temp, CPU/RAM indicators, Terminal Log)
 */

import { Store } from './store.js?v=2026-12-14-12';

export const HUD = {
  initLayoutScaling() {
    if (window.__jarvisScalingInit) return;
    window.__jarvisScalingInit = true;
    const H = 715;
    let maxH = { p: 0, l: 0 };
    let lastW = 0;
    let lastH = 0;
    let queued = false;
    const measure = () => {
      queued = false;
      const w = window.innerWidth;
      const h = window.innerHeight;
      const k = w > h ? 'l' : 'p';
      maxH[k] = Math.max(maxH[k], h);
      const root = document.documentElement;
      if (w !== lastW || maxH[k] > lastH) {
        const s = Math.max(0.8, Math.min(1.45, Math.min(w / 360, maxH[k] / H)));
        root.style.setProperty('--s', s.toFixed(3));
        root.style.setProperty('--vh', (maxH[k] / 100) + 'px');
        lastW = w;
        lastH = maxH[k];
      }
    };
    const fit = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener('orientationchange', () => {
      maxH = { p: 0, l: 0 };
      lastW = 0;
      lastH = 0;
      setTimeout(fit, 280);
    });
    const resetScroll = () => {
      if (window.scrollY) window.scrollTo(0, 0);
      const sc = document.scrollingElement || document.documentElement;
      if (sc && sc.scrollTop) sc.scrollTop = 0;
    };
    let kbTimer = null;
    document.addEventListener('focusin', (e) => {
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        clearTimeout(kbTimer);
        document.documentElement.classList.add('kb-open');
      }
    });
    document.addEventListener('focusout', () => {
      clearTimeout(kbTimer);
      kbTimer = setTimeout(() => {
        const tag = document.activeElement?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
          document.documentElement.classList.remove('kb-open');
        }
        resetScroll();
      }, 90);
    });
  },

  initRain(canvas) {
    if (!canvas || canvas.dataset.rainReady || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    canvas.dataset.rainReady = '1';
    const ctx = canvas.getContext('2d');
    let W = 0, H = 0, cols = [], sc = 1, fs = 12, lh = 16, last = 0;

    const rnd = (a, b) => a + Math.random() * (b - a);
    const bit = () => (Math.random() < 0.5 ? '0' : '1');

    const regen = () => {
      sc = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--s')) || 1;
      fs = Math.round(12 * sc);
      lh = fs * 1.4;
      const n = Math.max(8, Math.round(W / (fs * 2.1)));
      cols = [];
      for (let k = 0; k < n; k++) {
        const x = ((k + 0.5) * W) / n;
        const edge = Math.pow(Math.abs(x - W / 2) / (W / 2), 1.6);
        const len = Math.round(rnd(6, 15));
        cols.push({
          x,
          y: rnd(-H * 0.3, H),
          v: rnd(18, 44) * sc,
          len,
          a: 0.08 + 0.44 * edge,
          b: Array.from({ length: len }, bit),
        });
      }
    };

    const fit = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (!w || !h) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.round(w * dpr);
      const ch = Math.round(h * dpr);
      // Only grow/reallocate the canvas when width changes or height increases;
      // shrinking height when the keyboard opens will not reallocate GPU memory.
      if (canvas.width !== cw || ch > canvas.height) {
        canvas.width = cw;
        canvas.height = ch;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      H = h;
      if (w !== W) { W = w; regen(); }
    };

    fit();
    window.addEventListener('resize', fit);

    const frame = (t) => {
      requestAnimationFrame(frame);
      if (t - last < 50 || document.hidden) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) { last = t; return; }
      const authOpen = document.getElementById('authHost')?.hidden === false;
      const toolOpen = document.getElementById('toolSheet')?.hidden === false;
      const paneOpen = !!document.querySelector('.screen-pane.open');
      if (authOpen || toolOpen || paneOpen) { last = t; return; }
      const dt = Math.min((t - last) / 1000, 0.1);
      last = t;
      ctx.clearRect(0, 0, W, H);
      ctx.font = `${fs}px "Share Tech Mono", monospace`;
      ctx.textAlign = 'center';
      for (let k = 0; k < cols.length; k++) {
        const c = cols[k];
        c.y += c.v * dt;
        if (c.y - c.len * lh > H) {
          c.y = rnd(-H * 0.3, 0);
          c.v = rnd(18, 44) * sc;
        }
        if (Math.random() < 0.07) c.b[(Math.random() * c.len) | 0] = bit();
        for (let j = 0; j < c.len; j++) {
          const y = c.y - j * lh;
          if (y < -lh || y > H + lh) continue;
          ctx.globalAlpha = Math.min(1, c.a * (1 - j / c.len) * (j === 0 ? 1.6 : 1));
          ctx.fillStyle = j === 0 ? '#d6f6ff' : '#19c8ff';
          ctx.fillText(c.b[j], c.x, y);
        }
      }
      ctx.globalAlpha = 1;
    };
    requestAnimationFrame(frame);
  },

  initBootAndLock(onUnlocked) {
    const s = Store.getSettings();
    const introHost = document.getElementById('introHost');
    const lockHost = document.getElementById('lockHost');
    const mainApp = document.querySelector('main.app');
    const skipIntro = !!window.__jarvisSkipIntro;
    const skipLock = !!window.__jarvisSkipLock;

    const unlock = () => {
      document.documentElement.classList.remove('lock', 'intro');
      if (mainApp) mainApp.removeAttribute('inert');
      if (onUnlocked) onUnlocked();
    };

    const startLock = () => {
      if (!s.lockEnabled || !lockHost || skipLock) {
        if (lockHost) lockHost.remove();
        unlock();
        return;
      }
      lockHost.hidden = false;
      this._wireLockScreen(lockHost, () => {
        lockHost.remove();
        unlock();
      });
    };

    if (!s.introEnabled || !introHost || skipIntro) {
      if (introHost && !window.__jarvisBootManagedIntro) introHost.remove();
      if (!window.__jarvisBootManagedIntro) document.documentElement.classList.remove('intro');
      startLock();
      return;
    }

    if (mainApp) mainApp.setAttribute('inert', '');
    let done = false;
    const finishIntro = () => {
      if (done) return;
      done = true;
      const boot = document.getElementById('boot');
      if (boot) boot.classList.add('out');
      setTimeout(() => {
        introHost.remove();
        document.documentElement.classList.remove('intro');
        startLock();
      }, 650);
    };

    const skipBtn = document.getElementById('skipIntroBtn');
    if (skipBtn) skipBtn.addEventListener('click', finishIntro);
    setTimeout(finishIntro, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 800 : 3200);
  },

  _wireLockScreen(host, onSuccess) {
    const lockEl = document.getElementById('lock');
    const dots = document.getElementById('lockDots');
    const msg = document.getElementById('lockMsg');
    const ttl = document.getElementById('lockTtl');
    const sub = document.getElementById('lockSub');
    const clk = document.getElementById('lockClk');
    const pad = document.getElementById('lockPad');

    let code = '';
    let started = 0;
    let busy = false;
    let fails = 0;
    let until = 0;
    let done = false;
    let timer = null;

    const p2 = (n) => (n < 10 ? '0' : '') + n;
    const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

    const paintClock = () => {
      if (!document.getElementById('lockHost')) { clearInterval(clkTimer); return; }
      const t = new Date();
      const h = t.getHours();
      clk.textContent = `${DAYS[t.getDay()]} ${t.getDate()} ${MON[t.getMonth()]} · ${h % 12 || 12}:${p2(t.getMinutes())}:${p2(t.getSeconds())} ${h < 12 ? 'AM' : 'PM'}`;
    };
    paintClock();
    const clkTimer = setInterval(paintClock, 1000);

    const validCodes = () => {
      const out = [];
      [Date.now(), started].forEach(ms => {
        if (!ms) return;
        const t = new Date(ms);
        const h = t.getHours();
        const m = t.getMinutes();
        out.push(String(h % 12 || 12) + p2(m), p2(h) + p2(m));
      });
      return out;
    };

    const renderDots = () => {
      for (let i = 0; i < 4; i++) {
        dots.children[i].classList.toggle('on', i < code.length);
      }
    };

    const say = (t, c = '') => {
      msg.textContent = t;
      msg.className = 'msg' + (c ? ' ' + c : '');
    };

    const grant = () => {
      done = true;
      lockEl.classList.add('ok');
      dots.classList.add('ok');
      ttl.textContent = 'ACCESS GRANTED';
      sub.textContent = 'IDENTITY CONFIRMED';
      say('WELCOME BACK, SIR', 'ok');
      try { if (navigator.vibrate) navigator.vibrate([30, 40, 60]); } catch { /* ignore */ }
      setTimeout(() => {
        lockEl.classList.add('out');
        clearInterval(clkTimer);
        setTimeout(onSuccess, 650);
      }, 750);
    };

    const deny = () => {
      fails++;
      lockEl.classList.add('bad');
      dots.classList.add('bad');
      say('ACCESS DENIED', 'bad');
      try { if (navigator.vibrate) navigator.vibrate(100); } catch { /* ignore */ }
      setTimeout(() => {
        lockEl.classList.remove('bad');
        dots.classList.remove('bad');
        code = '';
        renderDots();
        busy = false;
        if (fails >= 5) {
          until = Date.now() + 30000;
          fails = 0;
          clearInterval(timer);
          const upd = () => {
            const left = Math.ceil((until - Date.now()) / 1000);
            if (left <= 0) { clearInterval(timer); say(''); return; }
            say(`TOO MANY ATTEMPTS. WAIT ${left}s`, 'bad');
          };
          upd();
          timer = setInterval(upd, 500);
        } else {
          say(`ATTEMPTS LEFT: ${5 - fails}`);
        }
      }, 650);
    };

    const submit = () => {
      busy = true;
      setTimeout(() => {
        if (validCodes().includes(code)) grant();
        else deny();
      }, 140);
    };

    const press = (k) => {
      if (busy || done) return;
      if (Date.now() < until) return;
      if (k === 'ok') {
        if (code.length < 3) { say('CODE TOO SHORT', 'bad'); return; }
        submit();
        return;
      }
      if (k === 'del') code = code.slice(0, -1);
      else if (k === 'clr') code = '';
      else if (code.length < 4) {
        if (!code) started = Date.now();
        code += k;
      }
      if (!code) started = 0;
      renderDots();
      if (msg.textContent && !msg.classList.contains('bad')) say('');
      if (code.length >= 3 && validCodes().includes(code)) submit();
      else if (code.length === 4) submit();
    };

    pad.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b) press(b.dataset.k);
    });

    const keyHandler = (e) => {
      if (done || !document.getElementById('lockHost') || document.getElementById('introHost')) return;
      if (/^[0-9]$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('del');
      else if (e.key === 'Enter') press('ok');
      else if (e.key === 'Escape') press('clr');
    };
    document.addEventListener('keydown', keyHandler);
  },

  initTelemetry() {
    const $ = (id) => document.getElementById(id);

    // Live clock
    const tickClock = () => {
      const d = new Date();
      const s = d.getSeconds();
      const p = (s + d.getMilliseconds() / 1000) / 60;
      const parts = {};
      new Intl.DateTimeFormat('en-US', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
      }).formatToParts(d).forEach(x => { parts[x.type] = x.value; });
      if ($('hm')) $('hm').textContent = `${parts.hour}:${parts.minute}`;
      if ($('ss')) $('ss').textContent = `:${parts.second} ${parts.dayPeriod}`;
      if ($('sk')) $('sk').style.left = (p * 100) + '%';
      if ($('sf')) $('sf').style.width = (p * 100) + '%';
    };
    tickClock();
    setInterval(tickClock, 200);

    // Network status
    const syncNet = () => {
      const on = navigator.onLine;
      if ($('netStat')) {
        $('netStat').textContent = on ? 'Connected' : 'Offline';
        $('netStat').style.color = on ? '' : '#ff5555';
      }
    };
    syncNet();
    window.addEventListener('online', syncNet);
    window.addEventListener('offline', syncNet);

    // Battery API
    if (navigator.getBattery) {
      navigator.getBattery().then(b => {
        const upd = () => {
          if ($('batStat')) {
            $('batStat').textContent = Math.round(b.level * 100) + '%' + (b.charging ? ' ⚡' : '');
            $('batStat').style.color = b.charging ? '#4ade80' : '';
          }
        };
        upd();
        b.addEventListener('levelchange', upd);
        b.addEventListener('chargingchange', upd);
      }).catch(() => { if ($('batStat')) $('batStat').textContent = 'N/A'; });
    } else if ($('batStat')) {
      $('batStat').textContent = 'N/A';
    }

    // ===== Live system load =====
    // A web page cannot read total CPU/GPU load or the device temperature
    // sensor. Instead of inventing numbers we measure real signals:
    //  - CPU row: how much of each second the main thread is blocked
    //    (event-loop lag + long tasks) — a real measurement, shown with ≈.
    //  - GPU row: real rendering load derived from measured frames per second
    //    against the screen's real refresh rate — shown with ≈.
    //  - TEMP: N/A in a browser; a real sensor value when the APK's native
    //    bridge (window.JarvisNative.read()) is present.
    const cores = navigator.hardwareConcurrency || 0;
    const clampPct = (n) => Math.max(0, Math.min(99, Math.round(n)));
    const setRow = (vId, bId, text, pct) => {
      if ($(vId)) $(vId).textContent = text;
      if ($(bId)) $(bId).style.width = clampPct(pct) + '%';
    };

    // Native bridge contract (Android APK):
    // window.JarvisNative.read() returns JSON { cpuLoad, gpuLoad, tempC }
    // (object or string) from a synchronous WebView JS interface. A Capacitor
    // plugin (JarvisTelemetry, async read()) is also supported.
    let nativeSnapshot = null;
    const capTelemetry = window.Capacitor?.Plugins?.JarvisTelemetry;
    if (capTelemetry && typeof capTelemetry.read === 'function') {
      const pull = () => capTelemetry.read().then((d) => { nativeSnapshot = d; }).catch(() => {});
      pull();
      setInterval(pull, 1000);
    }
    const readNative = () => {
      try {
        const n = window.JarvisNative;
        if (!n) return nativeSnapshot;
        const raw = typeof n.read === 'function' ? n.read()
          : (typeof n.getTelemetry === 'function' ? n.getTelemetry() : null);
        if (!raw) return nativeSnapshot;
        const d = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return d && typeof d === 'object' ? d : nativeSnapshot;
      } catch { return nativeSnapshot; }
    };

    // --- Frame sampling (real FPS / render load / thread blocking) ---
    let frames = 0;
    let frameStart = performance.now();
    let lastFrameAt = performance.now();
    let jankMs = 0;          // time spent in frames that stalled >100 ms
    let fps = 60;
    let peakFps = 60;
    let rafOn = !document.hidden;

    const sampleFrame = (now) => {
      if (!rafOn) return;
      const delta = now - lastFrameAt;
      lastFrameAt = now;
      if (delta > 100) jankMs += delta;
      frames++;
      const dt = now - frameStart;
      if (dt >= 1000) {
        fps = Math.round((frames * 1000) / dt);
        frames = 0;
        frameStart = now;
        // Highest observed rate approximates the panel refresh rate.
        if (fps > peakFps && fps <= 144) peakFps = fps;
      }
      requestAnimationFrame(sampleFrame);
    };
    requestAnimationFrame(sampleFrame);

    // --- Main-thread blocking (real CPU pressure) ---
    const LAG_STEP = 500;
    let lastLagAt = performance.now();
    let lagSamples = [];
    setInterval(() => {
      const now = performance.now();
      const late = Math.max(0, now - lastLagAt - LAG_STEP);
      lastLagAt = now;
      lagSamples.push(late);
      if (lagSamples.length > 8) lagSamples.shift();
    }, LAG_STEP);

    let longMs = 0;
    if (window.PerformanceObserver) {
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) longMs += e.duration || 0;
        }).observe({ entryTypes: ['longtask'] });
      } catch { /* not supported */ }
    }

    const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

    const paintTemp = (tempC, browser, source) => {
      if (tempC == null) {
        if ($('tf')) $('tf').style.width = '0%';
        if ($('tk')) $('tk').style.left = '0%';
        if ($('tv')) {
          $('tv').textContent = browser ? 'N/A' : '--°C';
          $('tv').title = browser
            ? 'Browsers cannot read the device temperature sensor. The Android app shows the real value.'
            : 'No readable temperature sensor on this device.';
        }
        return;
      }
      const p = Math.max(0, Math.min(1, (tempC - 15) / 30));
      const hot = p > 0.65;
      const c = hot ? '#ffb020' : '#19c8ff';
      if ($('tk')) { $('tk').style.left = (p * 100) + '%'; $('tk').style.borderColor = c; }
      if ($('tf')) { $('tf').style.width = (p * 100) + '%'; $('tf').style.background = c; }
      if ($('tv')) {
        $('tv').textContent = tempC.toFixed(1) + '°C';
        $('tv').title = 'Live device temperature' + (source ? ' · ' + source : '');
      }
    };

    const tickSys = () => {
      const native = readNative();
      if (native && native.cpuLoad != null && Number.isFinite(Number(native.cpuLoad))) {
        const cpu = clampPct(Number(native.cpuLoad));
        const gpu = native.gpuLoad == null ? NaN : Number(native.gpuLoad);
        setRow('cpuv', 'cpub', `${cores ? cores + 'C · ' : ''}${cpu}%`, cpu);
        if (Number.isFinite(gpu)) setRow('gpuv', 'gpub', `${clampPct(gpu)}%`, gpu);
        else setRow('gpuv', 'gpub', 'N/A', 0);
        const temp = native.tempC == null ? null : Number(native.tempC);
        paintTemp(Number.isFinite(temp) ? temp : null, false, native.tempSource || '');
        return;
      }

      // CPU: share of each second the main thread was blocked. Three real
      // signals are combined so a stalled frame cannot be missed.
      const lagPct = avg(lagSamples) / LAG_STEP * 100;
      const longPct = longMs / 2000 * 100;
      const jankPct = jankMs / 2000 * 100;
      longMs = 0;
      jankMs = 0;
      const cpuPct = clampPct(Math.max(lagPct, longPct, jankPct));
      setRow('cpuv', 'cpub', `${cores ? cores + 'C · ≈' : '≈'}${cpuPct}%`, cpuPct);

      // GPU: missed frames against the panel's refresh rate.
      const gpuPct = clampPct(((peakFps - Math.min(fps, peakFps)) / peakFps) * 100);
      setRow('gpuv', 'gpub', `≈${gpuPct}%`, gpuPct);

      // Browser: no temperature sensor exists, so show it honestly.
      paintTemp(null, true);
    };
    tickSys();
    setInterval(tickSys, 1000);

    // Pause sampling while the tab is hidden so the HUD costs nothing in the
    // background and never freezes on an old value.
    document.addEventListener('visibilitychange', () => {
      rafOn = !document.hidden;
      frames = 0;
      frameStart = performance.now();
      lastFrameAt = performance.now();
      lastLagAt = performance.now();
      lagSamples = [];
      longMs = 0;
      jankMs = 0;
      if (rafOn) requestAnimationFrame(sampleFrame);
      tickSys();
    });

    paintTemp(null, true);
  },

  log(text, level = '') {
    const term = document.getElementById('hudTerm');
    if (!term) return;
    const cursorRow = term.querySelector('.term-cur-row');
    const div = document.createElement('div');
    div.className = 'tline' + (level ? ' ' + level : '');
    div.textContent = text;
    if (cursorRow) term.insertBefore(div, cursorRow);
    else term.appendChild(div);
    while (term.querySelectorAll('.tline').length > 18) {
      const first = term.querySelector('.tline');
      if (first) first.remove();
      else break;
    }
    term.scrollTop = term.scrollHeight;
  }
};
