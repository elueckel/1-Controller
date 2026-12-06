// /integration-guide: copy the prompt text. Nothing is sent anywhere. textContent only.
import { loadLang } from './ui.mjs';

const { t: T } = await loadLang();
const $ = (s) => document.querySelector(s);
const say = (m) => { $('#msg').textContent = m; };

$('#ig-copy').addEventListener('click', async () => {
  const pre = $('#ig-prompt-text');
  try {
    // the admin port is plain HTTP, so navigator.clipboard is usually missing: fall back to selecting the text
    await navigator.clipboard?.writeText(pre.textContent);
    if (navigator.clipboard) { say(T('integrations.prompt.copied')); return; }
  } catch { /* fall through to the selection */ }
  getSelection().selectAllChildren(pre);
  say(T('integrations.prompt.selected'));
});
