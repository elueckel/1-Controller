'use strict';

// Admin API of the energy manager: GET / PUT /api/v1/manager, PUT /api/v1/manager/live (dry run <-> live) (login and Host check come from the admin server). Nothing of this exists on the user port.

function createManagerRoutes({ manager, usage = null }) {
  // rules that already switch an entry are shown next to it
  const view = () => {
    const out = manager.view();
    out.switches = out.switches.map((w) => ({ ...w, usedBy: usage ? usage.usedBy('entity', w.id).filter((u) => u.type !== 'manager').map((u) => u.name) : [] }));
    return out;
  };
  return async (req, res, { url, rawBody, json }) => {
    const p = url.split('?')[0];
    const live = p === '/api/v1/manager/live';
    if (!live && p !== '/api/v1/manager') return false;
    if (req.method === 'GET' && !live) { json(view()); return true; }
    if (req.method !== 'PUT') return false;
    let body = null;
    try { body = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
    try { if (live) manager.setLive(body); else manager.saveSettings(body); } catch (err) { json({ error: err.message }, 400); return true; }
    json(view());
    return true;
  };
}

module.exports = { createManagerRoutes };
