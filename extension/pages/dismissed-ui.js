import { DISMISSED_KEY, loadDismissed, dismissedEntries } from '../lib/dismissed.js';
import { formatDate } from '../lib/badge.js';
import { hostnameOf, normalizeUrl } from '../lib/url.js';
import { sendMessage } from '../lib/messaging.js';

const $ = (id) => document.getElementById(id);

function row(entry) {
  const li = document.createElement('li');
  li.dataset.key = normalizeUrl(entry.url);
  const text = document.createElement('span');
  text.className = 'dismissed-text';
  const link = document.createElement('a');
  link.href = entry.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = entry.title;
  link.title = entry.url;
  const sub = document.createElement('span');
  sub.className = 'muted';
  sub.textContent = `${hostnameOf(entry.url)} ・ ${formatDate(entry.at)} に付けました`;
  text.append(link, sub);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'dismissed-remove';
  remove.textContent = '× を外す';
  remove.setAttribute('aria-label', `${entry.title}: × を外す`);
  li.append(text, remove);
  return li;
}

export function setupDismissed({ setStatus }) {
  async function render() {
    const entries = dismissedEntries(await loadDismissed());
    $('dismissed-count').textContent = String(entries.length);
    if (!$('dismissed-dialog').open) return;
    $('dismissed-list').replaceChildren(...entries.map(row));
    $('dismissed-empty').hidden = entries.length > 0;
  }

  $('dismissed-open').addEventListener('click', () => {
    $('dismissed-dialog').showModal();
    render();
  });
  $('dismissed-list').addEventListener('click', async (event) => {
    const button = event.target.closest('.dismissed-remove');
    if (!button) return;
    button.disabled = true;
    try {
      await sendMessage({ type: 'removeDismissed', key: button.closest('li').dataset.key });
    } catch (e) {
      button.disabled = false;
      setStatus(`× を外せませんでした: ${e.message}`);
    }
  });
  // サイドパネルや右クリックで付け外ししたときも、開いている一覧と件数を合わせる。
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[DISMISSED_KEY]) render();
  });
  render();
}
