// popup.js — Crumbs v1.1
'use strict';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

let logFilter = 'ALL';
let allLogs   = [];
let paused    = false;

// ── Tab detection ─────────────────────────────────────────────────
function checkActiveTab() {
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    const tab    = tabs[0];
    const url    = tab?.url || '';
    const onSite = url.includes('solmoon.gg');
    const warn   = $('site-warn');

    if (!onSite) {
      warn.style.display = 'block';
      $('go-link').onclick = e => {
        e.preventDefault();
        chrome.tabs.create({ url: 'https://solmoon.gg' });
        window.close();
      };
    } else {
      warn.style.display = 'none';
    }

    if (onSite && tab?.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'PING' }, () => {
        if (chrome.runtime.lastError) {
          chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['content.js'],
          }).catch(() => {});
        }
      });
    }
  });
}

// ── Tabs ──────────────────────────────────────────────────────────
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    $('tab-' + tab.dataset.tab).classList.add('active');
  });
});

// ── Log filters ───────────────────────────────────────────────────
document.querySelectorAll('.lf[data-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.lf[data-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    logFilter = btn.dataset.filter;
    renderLogs();
  });
});
$('btn-clr').addEventListener('click', () => {
  allLogs = [];
  chrome.storage.local.set({ crumbs_logs: [] });
  renderLogs();
});

// ── Controls ──────────────────────────────────────────────────────
$('btn-pause').addEventListener('click', () => {
  paused = !paused;
  $('btn-pause').textContent = paused ? 'RESUME' : 'PAUSE';
  $('btn-pause').style.color = paused ? 'var(--warn)' : '';
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    if (tabs[0]?.id) chrome.tabs.sendMessage(tabs[0].id, {
      type: 'SET_CONFIG',
      config: { MIN_CONFIDENCE: paused ? 999 : 0.25 }
    }).catch(()=>{});
  });
});

$('btn-reset').addEventListener('click', () => {
  chrome.storage.local.set({ crumbs_stats: { wins:0, losses:0, streak:0, bestStreak:0 } });
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    if (tabs[0]?.id) chrome.tabs.sendMessage(tabs[0].id, { type: 'RESET_STATS' }).catch(()=>{});
  });
  updateStats({ wins:0, losses:0, streak:0, bestStreak:0, accuracy:'--', total:0 });
});

// ── Renderers ─────────────────────────────────────────────────────
function fmt(p, dec) {
  dec = dec || 3;
  const n = parseFloat(p);
  return (p == null || isNaN(n)) ? '--.---' : '$' + n.toFixed(dec);
}

function updatePrices(pr) {
  if (!pr) return;
  if (pr.binance != null) {
    $('bin-price').textContent = fmt(pr.binance);
    $('bin-sub').textContent   = 'live feed \u2713';
    $('bin-sub').className     = 'p-sub up';
  }
  if (pr.solmoon != null) $('sol-price').textContent = fmt(pr.solmoon);
  if (pr.lag != null) {
    const lag = parseFloat(pr.lag);
    $('sol-sub').textContent = 'Δ ' + (lag>=0?'▲':'▼') + Math.abs(lag).toFixed(4);
    $('sol-sub').className   = 'p-sub ' + (lag>=0?'up':'down');
  }
}

function updatePrediction(pred) {
  if (!pred) {
    $('dir-badge').textContent = 'WAIT';
    $('dir-badge').className   = 'dir-badge none';
    $('conf-pct').textContent  = '--%';
    $('conf-fill').style.width = '0%';
    return;
  }
  const isUp = pred.direction === 'UP';
  const conf = parseFloat(pred.confidence) || 0;
  $('dir-badge').textContent = pred.direction;
  $('dir-badge').className   = 'dir-badge ' + (isUp ? 'up' : 'down');
  $('conf-pct').textContent  = conf.toFixed(1) + '%';
  $('conf-fill').style.width = Math.min(100, conf) + '%';
  $('conf-fill').className   = 'conf-fill ' + (conf>=60?'high':conf<35?'low':'');
  if (pred.ts) $('pred-ts').textContent = new Date(pred.ts).toTimeString().slice(0,8);
  $('dr-pred').textContent  = pred.predicted ? fmt(pred.predicted, 4) : '--';
  $('dr-slope').textContent = pred.slope
    ? (parseFloat(pred.slope)>=0?'+':'') + parseFloat(pred.slope).toFixed(6) : '--';
  $('dr-r2').textContent = pred.r2 ? parseFloat(pred.r2).toFixed(4) : '--';
}

function updateStats(st) {
  if (!st) return;
  $('s-wins').textContent   = st.wins   ?? 0;
  $('s-losses').textContent = st.losses ?? 0;
  $('s-acc').textContent    = st.accuracy != null ? st.accuracy + '%' : '--%';
  $('dr-total').textContent = st.total  ?? 0;
  $('dr-best').textContent  = st.bestStreak ?? 0;
  const str = st.streak ?? 0;
  $('s-streak').textContent = str >= 0 ? '+' + str : '' + str;
  $('s-streak').className   = 'sc-val ' + (str>0?'up':str<0?'down':'');
}

function updateStatus(active, calibrated, pending) {
  $('dot').className       = active ? 'dot live' : 'dot';
  $('sb-dot').className    = active ? 'sb-dot live' : 'sb-dot';
  $('sb-feed').textContent = active ? 'BINANCE LIVE' : 'DISCONNECTED';
  const cb = $('calib-badge');
  if (calibrated) {
    cb.textContent = 'CALIBRATED'; cb.className = 'calib-badge ok';
    $('sb-calib').textContent = 'Y-AXIS LOCKED';
  } else {
    cb.textContent = 'CALIBRATING'; cb.className = 'calib-badge';
    $('sb-calib').textContent = 'CALIBRATING\u2026';
  }
  $('dr-pend').textContent = pending ?? 0;
}

// ── Logs ──────────────────────────────────────────────────────────
function renderLogs() {
  const list = $('log-list');
  const src  = logFilter === 'ALL' ? allLogs
               : allLogs.filter(e => e.level === logFilter);
  if (!src.length) {
    list.innerHTML = '<div class="no-logs">No log entries.</div>';
    return;
  }
  list.innerHTML = src.slice(-300).reverse().map(e => {
    const ts = new Date(e.ts).toTimeString().slice(0,8);
    return '<div class="log-item">'
      + '<span class="li-ts">' + ts + '</span>'
      + '<span class="li-lvl ' + e.level + '">' + e.level + '</span>'
      + '<span class="li-msg">' + esc(e.msg) + '</span>'
      + '</div>';
  }).join('');
}

// ── Clock ─────────────────────────────────────────────────────────
setInterval(() => { $('sb-clock').textContent = new Date().toTimeString().slice(0,8); }, 1000);

// ── Storage sync ──────────────────────────────────────────────────
function applyAll(data) {
  if (data.crumbs_prices)     updatePrices(data.crumbs_prices);
  if (data.crumbs_prediction) updatePrediction(data.crumbs_prediction);
  if (data.crumbs_stats)      updateStats(data.crumbs_stats);
  if (data.crumbs_logs)       { allLogs = data.crumbs_logs; renderLogs(); }
  updateStatus(
    data.crumbs_active     ?? false,
    data.crumbs_calibrated ?? false,
    data.crumbs_pending    ?? 0
  );
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const flat = {};
  for (const [k, v] of Object.entries(changes)) flat[k] = v.newValue;
  applyAll(flat);
});

// ── Init ──────────────────────────────────────────────────────────
checkActiveTab();
chrome.storage.local.get(null, applyAll);
setInterval(() => chrome.storage.local.get(null, applyAll), 1500);
