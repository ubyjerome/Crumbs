// content.js — Crumbs Extension
// Injected into solmoon.gg
// Educational / research tool — for analysis of prediction accuracy only.

; (function () {
  'use strict';

  // ─── GUARD: prevent double-injection ────────────────────────────────────────
  if (window.__CRUMBS_LOADED__) return;
  window.__CRUMBS_LOADED__ = true;

  // ═══════════════════════════════════════════════════════════════════════════
  //  CONFIGURATION
  // ═══════════════════════════════════════════════════════════════════════════

  /**
 * 
 * 350px from canva start
 * 1157px total length
 * 642px prediction zone
 */


  const CFG = {
    WS_URL: 'wss://stream.binance.com:9443/ws/solusdt@aggTrade',
    SOLMOON_LAG_MS: 3000,           // solmoon trails Binance by ~3s
    PREDICT_INTERVAL: 1000,           // run prediction every 1s
    BUFFER_MAX: 900,            // ~30s at ~30 ticks/s
    REGRESSION_WINDOW: 5000,           // use last 5s of data for regression
    MIN_CONFIDENCE: 0.25,           // minimum R² to fire a click
    CANVAS_SCAN_X: 0.68,           // scan rightmost 32% of canvas for price line
    PRED_X_RATIO: 0.88,           // click at 88% across canvas (prediction zone)
    RECONNECT_MS: 2500,
    CALIBRATE_INTERVAL: 800,            // re-calibrate Y mapping every 800ms
    LOG_FLUSH_INTERVAL: 2000,           // flush logs to storage every 2s
    DRIFT_SAMPLE_SIZE: 32,             // pixels sampled for drift detection
    DRIFT_COMP_WINDOW: 200,            // pixel search radius for drift tracking
    RESOLVE_AFTER_MS: 4500,           // score prediction 4.5s after placing
  };

  // ═══════════════════════════════════════════════════════════════════════════
  //  STATE
  // ═══════════════════════════════════════════════════════════════════════════
  const S = {
    // prices
    binancePrice: null,
    binancePriceTs: null,
    solmoonPrice: null,
    priceBuffer: [],

    // calibration: array of {price, y, ts}
    calibPoints: [],
    pixPerDollar: null,   // negative (price up → y down)
    refPoint: null,   // latest {price, y}

    // predictions
    lastPrediction: null,
    pending: [],

    // stats
    stats: { wins: 0, losses: 0, streak: 0, bestStreak: 0 },

    // canvas drift tracking
    driftRef: null,   // {pixels, x, y, canvasW, canvasH}
    driftOffset: { x: 0, y: 0 },

    // infra
    ws: null,
    overlayEl: null,
    overlayCanvas: null,  // our own canvas drawn over the chart
    logBuffer: [],
    calibrated: false,
    active: false,
  };

  // ═══════════════════════════════════════════════════════════════════════════
  //  LOGGING
  // ═══════════════════════════════════════════════════════════════════════════
  const LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, PREDICT: 3, WIN: 4, LOSS: 5, ERROR: 6 };

  function log(level, msg) {
    const entry = { level, msg, ts: Date.now() };
    S.logBuffer.push(entry);
    if (level !== 'DEBUG') console.log(`[CRUMBS:${level}] ${msg}`);
  }

  setInterval(() => {
    if (!S.logBuffer.length) return;
    const batch = S.logBuffer.splice(0);
    chrome.runtime.sendMessage({ type: 'LOG_BATCH', entries: batch }).catch(() => { });
  }, CFG.LOG_FLUSH_INTERVAL);

  // ═══════════════════════════════════════════════════════════════════════════
  //  BINANCE WEBSOCKET
  // ═══════════════════════════════════════════════════════════════════════════
  function connectBinance() {
    if (S.ws) { try { S.ws.close(); } catch (_) { } }

    S.ws = new WebSocket(CFG.WS_URL);
    S.ws.onopen = () => { S.active = true; log('INFO', 'Binance WS connected — solusdt@aggTrade'); };
    S.ws.onerror = () => { log('ERROR', 'Binance WS error'); };
    S.ws.onclose = () => {
      S.active = false;
      log('WARN', `Binance WS closed — reconnecting in ${CFG.RECONNECT_MS}ms`);
      setTimeout(connectBinance, CFG.RECONNECT_MS);
    };

    S.ws.onmessage = (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.e !== 'aggTrade') return;
        const price = parseFloat(d.p);
        if (!price || isNaN(price)) return;
        S.binancePrice = price;
        S.binancePriceTs = d.T;
        S.priceBuffer.push({ price, ts: Date.now() });
        if (S.priceBuffer.length > CFG.BUFFER_MAX) S.priceBuffer.shift();
      } catch (_) { }
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  DOM PRICE READER  (solmoon's price display element)
  // ═══════════════════════════════════════════════════════════════════════════
  function readSolmoonPrice() {
    // Primary: the exact selector from the user
    const candidates = [
      ...document.querySelectorAll('.font-spacegrotesk'),
      ...document.querySelectorAll('[class*="spacegrotesk"]'),
      ...document.querySelectorAll('[class*="SOL"]'),
    ];

    for (const el of candidates) {
      const t = el.textContent || '';
      const m = t.match(/\$\s*(\d{1,6}(?:\.\d{1,6})?)/);
      if (m) {
        const p = parseFloat(m[1]);
        // Sanity range for SOL price
        if (p > 1 && p < 50000) return p;
      }
    }

    // Fallback: scan all elements for SOL PRICE pattern
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent.trim();
      if ((t.includes('SOL') || t.includes('sol')) && t.includes('$')) {
        const m = t.match(/\$\s*(\d{1,6}(?:\.\d{1,6})?)/);
        if (m) {
          const p = parseFloat(m[1]);
          if (p > 1 && p < 50000) return p;
        }
      }
    }
    return null;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  CANVAS DETECTION
  // ═══════════════════════════════════════════════════════════════════════════
  function getLargestCanvas() {
    const cvs = Array.from(document.querySelectorAll('canvas'));
    if (!cvs.length) return null;
    return cvs.reduce((best, c) =>
      c.width * c.height > best.width * best.height ? c : best
    );
  }

  // Returns {data: Uint8Array, width, height, flipped} or null
  function readCanvasPixels(canvas) {
    if (!canvas || canvas.width < 10 || canvas.height < 10) return null;

    // Attempt 2D
    try {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const id = ctx.getImageData(0, 0, canvas.width, canvas.height);
        return { data: id.data, width: canvas.width, height: canvas.height, flipped: false };
      }
    } catch (_) { }

    // Attempt WebGL (note: Y-axis is flipped in WebGL readPixels)
    try {
      const gl = canvas.getContext('webgl') || canvas.getContext('webgl2');
      if (gl) {
        const buf = new Uint8Array(canvas.width * canvas.height * 4);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return { data: buf, width: canvas.width, height: canvas.height, flipped: true };
      }
    } catch (_) { }

    return null;
  }

  function getPixel(pxd, x, y) {
    const { data, width, height, flipped } = pxd;
    const ry = flipped ? (height - 1 - y) : y;
    const i = (ry * width + x) * 4;
    return { r: data[i], g: data[i + 1], b: data[i + 2], a: data[i + 3] };
  }

  // Scan for the horizontal price-indicator line (the dashed line at current price)
  // Returns the best-fit Y pixel or null
  function findPriceLineY(pxd) {
    const { width, height } = pxd;
    const xStart = Math.floor(width * CFG.CANVAS_SCAN_X);
    const xEnd = width - 4;
    const margin = Math.floor(height * 0.08);

    const rowScores = new Float32Array(height);

    for (let y = margin; y < height - margin; y++) {
      let bright = 0, cyan = 0, white = 0, total = 0;
      for (let x = xStart; x < xEnd; x += 2) {  // stride 2 for speed
        const px = getPixel(pxd, x, y);
        if (px.a < 40) continue;
        total++;
        const lum = 0.299 * px.r + 0.587 * px.g + 0.114 * px.b;
        if (lum > 160) bright++;
        // Cyan / teal (common chart line)
        if (px.b > 140 && px.g > 140 && px.r < 80) cyan++;
        // Near-white
        if (px.r > 200 && px.g > 200 && px.b > 200) white++;
        // Green (bullish)
        if (px.g > 150 && px.r < 80 && px.b < 80) bright += 0.5;
        // Red (bearish indicator)
        if (px.r > 150 && px.g < 80 && px.b < 80) bright += 0.5;
      }
      if (!total) continue;
      rowScores[y] = (bright * 1.0 + cyan * 2.5 + white * 1.2) / total;
    }

    // Smooth scores with a tiny 3-row blur
    const smoothed = new Float32Array(height);
    for (let y = 1; y < height - 1; y++) {
      smoothed[y] = (rowScores[y - 1] + rowScores[y] * 2 + rowScores[y + 1]) / 4;
    }

    let best = -1, bestScore = 0;
    for (let y = margin; y < height - margin; y++) {
      if (smoothed[y] > bestScore) { bestScore = smoothed[y]; best = y; }
    }

    return bestScore > 0.04 ? best : null;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  CANVAS DRIFT TRACKING
  // ═══════════════════════════════════════════════════════════════════════════
  // Sample a fingerprint from a region and later locate its shift
  function sampleFingerprint(pxd, cx, cy, size) {
    const half = Math.floor(size / 2);
    const pixels = [];
    for (let dy = -half; dy <= half; dy++) {
      for (let dx = -half; dx <= half; dx++) {
        const px = getPixel(pxd, cx + dx, cy + dy);
        pixels.push(px.r, px.g, px.b);
      }
    }
    return { pixels, cx, cy, size };
  }

  function matchFingerprint(pxd, fp, searchRadius) {
    let bestDx = 0, bestDy = 0, bestError = Infinity;
    const half = Math.floor(fp.size / 2);
    const stride = Math.ceil(searchRadius / 8); // coarse search first

    for (let dy = -searchRadius; dy <= searchRadius; dy += stride) {
      for (let dx = -searchRadius; dx <= searchRadius; dx += stride) {
        let err = 0;
        const samples = fp.size * fp.size;
        for (let i = 0; i < samples; i++) {
          const sx = fp.cx + dx + (i % fp.size) - half;
          const sy = fp.cy + dy + Math.floor(i / fp.size) - half;
          if (sx < 0 || sy < 0 || sx >= pxd.width || sy >= pxd.height) { err += 255 * 3; continue; }
          const px = getPixel(pxd, sx, sy);
          const base = i * 3;
          err += Math.abs(px.r - fp.pixels[base]) +
            Math.abs(px.g - fp.pixels[base + 1]) +
            Math.abs(px.b - fp.pixels[base + 2]);
        }
        if (err < bestError) { bestError = err; bestDx = dx; bestDy = dy; }
      }
    }

    // Fine search around best coarse match
    for (let dy = bestDy - stride; dy <= bestDy + stride; dy++) {
      for (let dx = bestDx - stride; dx <= bestDx + stride; dx++) {
        let err = 0;
        const samples = fp.size * fp.size;
        for (let i = 0; i < samples; i++) {
          const sx = fp.cx + dx + (i % fp.size) - half;
          const sy = fp.cy + dy + Math.floor(i / fp.size) - half;
          if (sx < 0 || sy < 0 || sx >= pxd.width || sy >= pxd.height) { err += 255 * 3; continue; }
          const px = getPixel(pxd, sx, sy);
          const base = i * 3;
          err += Math.abs(px.r - fp.pixels[base]) +
            Math.abs(px.g - fp.pixels[base + 1]) +
            Math.abs(px.b - fp.pixels[base + 2]);
        }
        if (err < bestError) { bestError = err; bestDx = dx; bestDy = dy; }
      }
    }

    const confidence = 1 - Math.min(1, bestError / (fp.size * fp.size * 255 * 3));
    return { dx: bestDx, dy: bestDy, confidence };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  Y-AXIS CALIBRATION  (price ↔ pixel mapping)
  // ═══════════════════════════════════════════════════════════════════════════
  function updateCalibration() {
    const price = readSolmoonPrice();
    if (!price) return;
    S.solmoonPrice = price;

    const canvas = getLargestCanvas();
    if (!canvas) return;

    const pxd = readCanvasPixels(canvas);
    if (!pxd) return;

    const lineY = findPriceLineY(pxd);
    if (lineY === null || lineY < 0) return;

    const point = { price, y: lineY, ts: Date.now() };
    S.calibPoints.push(point);
    if (S.calibPoints.length > 40) S.calibPoints.shift();

    // Recompute pixPerDollar from best pair of points with max price separation
    if (S.calibPoints.length >= 2) {
      let bestDelta = 0, bestPxPD = null;
      for (let i = 0; i < S.calibPoints.length; i++) {
        for (let j = i + 1; j < S.calibPoints.length; j++) {
          const dp = S.calibPoints[j].price - S.calibPoints[i].price;
          const dy = S.calibPoints[j].y - S.calibPoints[i].y;
          if (Math.abs(dp) > bestDelta && Math.abs(dy) > 2) {
            bestDelta = Math.abs(dp);
            bestPxPD = dp / dy;   // negative: price↑ → y↓
          }
        }
      }
      if (bestPxPD !== null && isFinite(bestPxPD)) {
        S.pixPerDollar = bestPxPD;
        S.calibrated = true;
      }
    }

    S.refPoint = point;

    // Set drift fingerprint every 5 calibrations
    if (S.calibPoints.length % 5 === 0) {
      const fpX = Math.floor(canvas.width * 0.3);  // left chart area — stable content
      const fpY = lineY;
      if (fpX > CFG.DRIFT_SAMPLE_SIZE && fpY > CFG.DRIFT_SAMPLE_SIZE) {
        S.driftRef = sampleFingerprint(pxd, fpX, fpY, CFG.DRIFT_SAMPLE_SIZE);
        S.driftOffset = { x: 0, y: 0 };
      }
    } else if (S.driftRef) {
      const match = matchFingerprint(pxd, S.driftRef, 40);
      if (match.confidence > 0.6) {
        S.driftOffset = { x: match.dx, y: match.dy };
      }
    }

    log('DEBUG', `Calib: $${price.toFixed(4)} → y=${lineY}  px/$ = ${S.pixPerDollar?.toFixed(3) ?? 'n/a'}  drift=(${S.driftOffset.x},${S.driftOffset.y})`);
  }

  function priceToCanvasY(price) {
    if (!S.refPoint || !S.pixPerDollar) return null;
    const delta = price - S.refPoint.price;
    // Apply drift compensation to Y
    return Math.round(S.refPoint.y + delta / S.pixPerDollar - S.driftOffset.y);
  }

  // Attempt to read price range labels from DOM as backup calibration
  function readDOMPriceAxis() {
    const priceLabels = [];
    document.querySelectorAll('[class*="price"], [class*="axis"], [class*="label"], [class*="tick"]').forEach(el => {
      const t = el.textContent.trim();
      const m = t.match(/^\$?\s*(\d{1,6}(?:\.\d{1,4})?)$/);
      if (m) {
        const p = parseFloat(m[1]);
        if (p > 1 && p < 50000) {
          const rect = el.getBoundingClientRect();
          priceLabels.push({ price: p, top: rect.top + rect.height / 2 });
        }
      }
    });
    return priceLabels.sort((a, b) => a.top - b.top);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  PREDICTION ENGINE  (lightweight linear regression + momentum)
  // ═══════════════════════════════════════════════════════════════════════════
  function runPrediction() {
    const buf = S.priceBuffer;
    if (buf.length < 8) return null;

    const now = Date.now();
    const recent = buf.filter(p => now - p.ts < CFG.REGRESSION_WINDOW);
    if (recent.length < 5) return null;

    const t0 = recent[0].ts;
    const xs = recent.map(p => (p.ts - t0) / 1000);
    const ys = recent.map(p => p.price);
    const n = xs.length;

    const sumX = xs.reduce((a, b) => a + b, 0);
    const sumY = ys.reduce((a, b) => a + b, 0);
    const sumXY = xs.reduce((s, x, i) => s + x * ys[i], 0);
    const sumXX = xs.reduce((s, x) => s + x * x, 0);
    const denom = n * sumXX - sumX * sumX;

    if (Math.abs(denom) < 1e-10) return null;

    const slope = (n * sumXY - sumX * sumY) / denom;
    const intercept = (sumY - slope * sumX) / n;

    // R² (goodness of fit)
    const meanY = sumY / n;
    const ssTot = ys.reduce((s, y) => s + (y - meanY) ** 2, 0);
    const ssRes = ys.reduce((s, y, i) => s + (y - (slope * xs[i] + intercept)) ** 2, 0);
    const r2 = ssTot > 1e-10 ? Math.max(0, 1 - ssRes / ssTot) : 0;

    // Momentum: recent velocity (last 1s vs 1s before that)
    const vel1 = buf.filter(p => now - p.ts < 1000);
    const vel2 = buf.filter(p => now - p.ts >= 1000 && now - p.ts < 2000);
    const avgVel1 = vel1.length ? vel1.reduce((s, p) => s + p.price, 0) / vel1.length : null;
    const avgVel2 = vel2.length ? vel2.reduce((s, p) => s + p.price, 0) / vel2.length : null;
    const momentum = (avgVel1 && avgVel2) ? avgVel1 - avgVel2 : 0;

    // Predict at (now + lag) seconds
    const currentSec = (now - t0) / 1000;
    const futureSec = currentSec + CFG.SOLMOON_LAG_MS / 1000;
    const predicted = slope * futureSec + intercept;
    const current = buf[buf.length - 1].price;
    const delta = predicted - current;

    // Combined signal: regression + momentum agreement
    const momentumSign = Math.sign(momentum);
    const regressionSign = Math.sign(slope);
    const agreement = momentumSign === regressionSign ? 1.2 : 0.8;
    const confidence = Math.min(0.99, r2 * agreement);

    return {
      direction: delta > 0 ? 'UP' : 'DOWN',
      delta,
      predictedPrice: predicted,
      currentPrice: current,
      confidence,
      slope,
      momentum,
      r2,
      timestamp: now,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  OVERLAY  (injected div layer over the chart canvas)
  // ═══════════════════════════════════════════════════════════════════════════
  function ensureOverlay(canvas) {
    if (S.overlayEl && document.contains(S.overlayEl)) return S.overlayEl;

    const wrap = canvas.parentElement;
    const cs = window.getComputedStyle(wrap);
    if (cs.position === 'static') wrap.style.position = 'relative';

    const ov = document.createElement('div');
    ov.id = '__crumbs_overlay__';
    ov.style.cssText = [
      'position:absolute', 'inset:0', 'pointer-events:none',
      'z-index:99998', 'overflow:hidden',
    ].join(';');
    wrap.appendChild(ov);
    S.overlayEl = ov;
    return ov;
  }

  function renderOverlay(canvas, pred) {
    const ov = ensureOverlay(canvas);
    const targetY = priceToCanvasY(pred.predictedPrice);
    if (targetY === null || targetY < 5 || targetY > canvas.height - 5) {
      ov.innerHTML = '';
      return;
    }

    const canvRect = canvas.getBoundingClientRect();
    const wrapRect = canvas.parentElement.getBoundingClientRect();
    const offX = canvRect.left - wrapRect.left;
    const offY = canvRect.top - wrapRect.top;

    const isUp = pred.direction === 'UP';
    const col = isUp ? '#00ffaa' : '#ff3366';
    const colFade = isUp ? '#00ffaa22' : '#ff336622';
    const sym = isUp ? '▲' : '▼';
    const confPct = Math.round(pred.confidence * 100);

    const predX = offX + Math.floor(canvas.width * CFG.PRED_X_RATIO);
    const boxY = offY + targetY;

    ov.innerHTML = `
      <!-- Horizontal target line -->
      <div style="
        position:absolute;
        left:${offX}px; top:${boxY - 1}px;
        width:${canvas.width}px; height:2px;
        background:linear-gradient(90deg, transparent 0%, ${col}55 30%, ${col}cc 70%, ${col}33 100%);
      "></div>

      <!-- Vertical time marker -->
      <div style="
        position:absolute;
        left:${predX - 1}px; top:${offY}px;
        width:1px; height:${canvas.height}px;
        border-left:1px dashed ${col}66;
      "></div>

      <!-- Prediction box -->
      <div style="
        position:absolute;
        left:${predX - 28}px; top:${boxY - 14}px;
        width:56px; height:28px;
        border:1.5px solid ${col};
        background:${colFade};
        box-shadow:0 0 12px ${col}55;
        display:flex; align-items:center; justify-content:center; gap:4px;
        font-family:monospace; font-size:11px; color:${col}; font-weight:bold;
        border-radius:3px;
        transition: top 150ms linear;
      ">
        <span>${sym}</span><span>${confPct}%</span>
      </div>

      <!-- Price label -->
      <div style="
        position:absolute;
        left:${offX + canvas.width - 70}px; top:${boxY - 12}px;
        background:#0a0e1a; border:1px solid ${col}88;
        color:${col}; font-family:monospace; font-size:10px;
        padding:2px 5px; border-radius:2px; white-space:nowrap;
      ">$${pred.predictedPrice.toFixed(3)}</div>
    `;
  }

  function clearOverlay() {
    if (S.overlayEl) S.overlayEl.innerHTML = '';
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  CLICK INJECTION
  // ═══════════════════════════════════════════════════════════════════════════
  function injectClick(canvas, x, y) {
    const rect = canvas.getBoundingClientRect();
    const clientX = rect.left + x;
    const clientY = rect.top + y;

    // Full mouse event sequence to fool chart libraries
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter',
      'pointermove', 'mousemove',
      'pointerdown', 'mousedown',
      'pointerup', 'mouseup',
      'click',
    ].forEach(type => {
      const isDown = type === 'pointerdown' || type === 'mousedown';
      const isMove = type.includes('move') || type.includes('over') || type.includes('enter');
      const evt = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX,
        clientY,
        screenX: window.screenX + clientX,
        screenY: window.screenY + clientY,
        button: 0,
        buttons: (isDown || isMove) ? 1 : 0,
      });
      canvas.dispatchEvent(evt);
    });

    log('INFO', `Click injected → canvas(${x}, ${y})  client(${Math.round(clientX)}, ${Math.round(clientY)})`);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  SCORING / RESOLUTION
  // ═══════════════════════════════════════════════════════════════════════════
  function resolvePending() {
    const now = Date.now();
    const price = S.solmoonPrice;
    if (!price) return;

    S.pending = S.pending.filter(p => {
      if (p.resolved) return false;
      if (now - p.ts < CFG.RESOLVE_AFTER_MS) return true; // not yet

      const moved = price - p.basePrice;
      const correct = (p.direction === 'UP' && moved > 0) ||
        (p.direction === 'DOWN' && moved < 0);

      p.resolved = true;
      p.correct = correct;

      if (correct) {
        S.stats.wins++;
        S.stats.streak = Math.max(0, S.stats.streak) + 1;
        if (S.stats.streak > S.stats.bestStreak) S.stats.bestStreak = S.stats.streak;
        log('WIN', `✓ ${p.direction} correct  (moved ${moved > 0 ? '+' : ''}${moved.toFixed(4)})  W${S.stats.wins}/L${S.stats.losses}`);
      } else {
        S.stats.losses++;
        S.stats.streak = Math.min(0, S.stats.streak) - 1;
        log('LOSS', `✗ ${p.direction} wrong    (moved ${moved > 0 ? '+' : ''}${moved.toFixed(4)})  W${S.stats.wins}/L${S.stats.losses}`);
      }
      return false;
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  STATE BROADCAST  (to popup)
  // ═══════════════════════════════════════════════════════════════════════════
  function broadcastState(pred) {
    const total = S.stats.wins + S.stats.losses;
    const acc = total ? (S.stats.wins / total * 100).toFixed(1) : '--';

    chrome.storage.local.set({
      crumbs_prices: {
        binance: S.binancePrice,
        solmoon: S.solmoonPrice,
        lag: S.binancePrice && S.solmoonPrice
          ? (S.binancePrice - S.solmoonPrice).toFixed(4) : null,
        delta: pred?.delta?.toFixed(4) ?? null,
      },
      crumbs_prediction: pred ? {
        direction: pred.direction,
        confidence: (pred.confidence * 100).toFixed(1),
        predicted: pred.predictedPrice.toFixed(4),
        current: pred.currentPrice.toFixed(4),
        slope: pred.slope.toFixed(6),
        r2: pred.r2.toFixed(3),
        ts: pred.timestamp,
      } : null,
      crumbs_stats: {
        ...S.stats,
        accuracy: acc,
        total,
      },
      crumbs_active: S.active,
      crumbs_calibrated: S.calibrated,
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  MAIN LOOP
  // ═══════════════════════════════════════════════════════════════════════════
  let loopTick = 0;

  function mainLoop() {
    loopTick++;

    // Calibrate every N ticks
    if (loopTick % Math.round(CFG.CALIBRATE_INTERVAL / CFG.PREDICT_INTERVAL) === 0) {
      updateCalibration();
    }

    resolvePending();

    const pred = runPrediction();
    S.lastPrediction = pred;

    const canvas = getLargestCanvas();

    if (pred && canvas) {
      if (pred.confidence >= CFG.MIN_CONFIDENCE) {
        renderOverlay(canvas, pred);

        const targetY = priceToCanvasY(pred.predictedPrice);
        if (targetY !== null && targetY > 5 && targetY < canvas.height - 5) {
          const clickX = Math.floor(canvas.width * CFG.PRED_X_RATIO);
          injectClick(canvas, clickX, targetY);

          S.pending.push({
            direction: pred.direction,
            basePrice: S.solmoonPrice ?? pred.currentPrice,
            predictedPrice: pred.predictedPrice,
            confidence: pred.confidence,
            ts: Date.now(),
            resolved: false,
          });

          log('PREDICT', `${pred.direction}  conf=${(pred.confidence * 100).toFixed(1)}%  Δ=${pred.delta.toFixed(5)}  target=$${pred.predictedPrice.toFixed(4)}`);
        }
      } else {
        clearOverlay();
        log('DEBUG', `Skipped (conf=${(pred.confidence * 100).toFixed(1)}% < min=${CFG.MIN_CONFIDENCE * 100}%)`);
      }
    }

    broadcastState(pred);

    setTimeout(mainLoop, CFG.PREDICT_INTERVAL);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  INIT
  // ═══════════════════════════════════════════════════════════════════════════
  (function init() {
    log('INFO', `Crumbs v1.0 initialised — ${location.hostname}`);
    log('INFO', `Lag target: ${CFG.SOLMOON_LAG_MS}ms  |  Regression window: ${CFG.REGRESSION_WINDOW}ms`);

    connectBinance();

    // Wait 2s for initial data before starting prediction loop
    setTimeout(() => {
      updateCalibration();
      setTimeout(mainLoop, 1000);
    }, 2000);

    // Listen for popup commands
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg.type === 'SET_CONFIG') {
        Object.assign(CFG, msg.config);
        log('INFO', `Config updated: ${JSON.stringify(msg.config)}`);
      }
      if (msg.type === 'RESET_STATS') {
        S.stats = { wins: 0, losses: 0, streak: 0, bestStreak: 0 };
        S.pending = [];
        log('INFO', 'Stats reset');
      }
    });
  })();

})();
