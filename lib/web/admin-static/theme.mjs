// Classic script in <head> (no flash): apply the stored theme before first paint.
try { const t = localStorage.getItem('ac-theme'); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; } catch { /* private mode */ }
