/**
 * HUD Controller:
 * - Responsive scale & viewport fit
 * - Binary rain canvas
 * - Boot Intro & Clock-Passcode Lock screen
 * - Live Telemetry (Clock, Battery, Network, Weather/Temp, CPU/RAM indicators, Terminal Log)
 */

import { Store } from './store.js?v=2026-12-12-9';

export const HUD = {
  initLayoutScaling() {
    const H = 715;
    let maxH = { p: 0, l: 0 };
    let queued = false;
    const measure = () => {
      queued = false;
      const vv = window.visualViewport;
      const w = window.innerWidth;
      const h = Math.round(vv ? vv.height : window.innerHeight);
      const k = w > h ? 'l' : 'p';
      maxH[k] = Math.max(maxH[k], h, window.innerHeight);
      const s = Math.max(0.8, Math.min(1.45, Math.min(w / 360, maxH[k] / H)));
      const root = document.documentElement;
      root.style.setProperty('--s', s.toFixed(3));
      root.style.setProperty('--vh', (h / 100) + 'px');
      root.style.setProperty('--app-h', h + 'px');
      // Prevent stuck scroll after keyboard close.
      const sc = document.scrollingElement || document.documentElement;
      if (sc && sc.scrollTop) sc.scrollTop = 0;
      if (window.scrollY) window.scrollTo(0, 0);
    };
    // The on-screen keyboard fires many visualViewport resize events while it
    // animates; coalescing them keeps typing responsive.
    const fit = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener('resize', fit);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fit);
      window.visualViewport.addEventListener('scroll', fit);
    }
    window.addEventListener('orientationchange', () => {
      maxH = { p: 0, l: 0 };
      setTimeout(fit, 280);
    });
    const resetScroll = () => {
      window.scrollTo(0, 0);
      const sc = document.scrollingElement || document.documentElement;
      if (sc) sc.scrollTop = 0;
      document.body.scrollTop = 0;
    };
    document.addEventListener('focusout', () => setTimeout(resetScroll, 80));
    document.addEventListener('focusin', () => setTimeout(resetScroll, 120));
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => setTimeout(resetScroll, 60));
    }
  },

  initRain(canvas) {
    if (!canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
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
      // Only reallocate the canvas when the size really changed (a keyboard
      // resize used to reallocate it dozens of times per second).
      if (canvas.width !== cw || canvas.height !== ch) {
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
      // Keep the keyboard / typing path light: no full-screen canvas repaint
      // while a text field is focused.
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) { last = t; return; }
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
      if (introHost) introHost.remove();
      document.documentElement.classList.remove('intro');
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

    // Real device info (web apps cannot read true CPU/GPU load).
    const cores = navigator.hardwareConcurrency || null;
    const mem = navigator.deviceMemory || null; // GB (Chrome/Android)
    const gpuInfo = (() => {
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
        if (!gl) return null;
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        if (dbg) return gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || null;
        return gl.getParameter(gl.RENDERER) || null;
      } catch { return null; }
    })();

    // Measure real main-thread lag as a simple load signal.
    let lastTick = performance.now();
    let lagPct = 0;
    const tickSys = () => {
      const now = performance.now();
      const drift = Math.max(0, now - lastTick - 2000);
      lastTick = now;
      // 0ms drift => ~5% baseline, bigger drift => higher load (real).
      lagPct = Math.max(3, Math.min(99, Math.round(5 + Math.min(95, drift / 20))));
      if ($('cpuv')) $('cpuv').textContent = cores ? `${cores}C · ${lagPct}%` : (lagPct + '%');
      if ($('cpub')) $('cpub').style.width = lagPct + '%';

      if (mem) {
        const memPct = Math.min(99, Math.round((mem / 16) * 100));
        if ($('gpuv')) $('gpuv').textContent = `${mem}GB RAM`;
        if ($('gpub')) $('gpub').style.width = Math.max(10, memPct) + '%';
      } else if (gpuInfo) {
        if ($('gpuv')) $('gpuv').textContent = 'WEBGL';
        if ($('gpub')) $('gpub').style.width = '60%';
      } else {
        if ($('gpuv')) $('gpuv').textContent = 'N/A';
        if ($('gpub')) $('gpub').style.width = '0%';
      }
    };
    tickSys();
    setInterval(tickSys, 2000);

    // Temperature indicator (Dhaka default or Geo if granted, non-blocking)
    const paintTemp = (tempC) => {
      if (tempC == null) return;
      const p = Math.max(0, Math.min(1, (tempC - 15) / 30));
      const hot = p > 0.65;
      const c = hot ? '#ffb020' : '#19c8ff';
      if ($('tk')) { $('tk').style.left = (p * 100) + '%'; $('tk').style.borderColor = c; }
      if ($('tf')) { $('tf').style.width = (p * 100) + '%'; $('tf').style.background = c; }
      if ($('tv')) $('tv').textContent = tempC.toFixed(1) + '°C';
    };
    if (navigator.onLine) {
      fetch('https://api.open-meteo.com/v1/forecast?latitude=23.8103&longitude=90.4125&current=temperature_2m')
        .then(r => r.ok ? r.json() : null)
        .then(d => { if (d?.current?.temperature_2m != null) paintTemp(d.current.temperature_2m); })
        .catch(() => {});
    }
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
