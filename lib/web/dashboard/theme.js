'use strict';
// Classic script in <head> of /dashboard: the app's theme and glass settings (same keys as app/app.mjs) before first paint.
try {
  const light = localStorage.getItem('ac-theme') === 'light';
  document.documentElement.dataset.glass = localStorage.getItem('ac-glass') === 'off' ? 'off' : 'on';
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  document.querySelector('meta[name=theme-color]').setAttribute('content', light ? '#E8F2F1' : '#0A121A');
} catch { /* storage blocked: the server's defaults stay */ }
