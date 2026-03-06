// background.js — Crumbs Extension Service Worker

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({
    crumbs_stats:      { wins: 0, losses: 0, streak: 0, bestStreak: 0 },
    crumbs_logs:       [],
    crumbs_prediction: null,
    crumbs_prices:     { binance: null, solmoon: null, lag: null, delta: null },
    crumbs_active:     false,
    crumbs_calibrated: false,
  });
});

// Relay messages from content → popup via storage events
// Also handles keepalive ping from content script
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'PING') {
    sendResponse({ type: 'PONG' });
    return true;
  }

  if (msg.type === 'STATE_UPDATE') {
    chrome.storage.local.set({
      crumbs_prices:     msg.prices     ?? undefined,
      crumbs_prediction: msg.prediction ?? undefined,
      crumbs_stats:      msg.stats      ?? undefined,
      crumbs_active:     msg.active     ?? undefined,
      crumbs_calibrated: msg.calibrated ?? undefined,
    });
    return;
  }

  if (msg.type === 'LOG_BATCH') {
    chrome.storage.local.get(['crumbs_logs'], (result) => {
      const logs = result.crumbs_logs || [];
      const merged = [...logs, ...msg.entries].slice(-600);
      chrome.storage.local.set({ crumbs_logs: merged });
    });
    return;
  }

  if (msg.type === 'RESET_STATS') {
    chrome.storage.local.set({
      crumbs_stats: { wins: 0, losses: 0, streak: 0, bestStreak: 0 },
    });
    return;
  }
});
