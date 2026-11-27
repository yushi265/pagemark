import { PagemarkDb } from '../lib/db.js';
import { createPageEditor } from './page-editor.js';

const LIST_URL = chrome.runtime.getURL('pages/list.html');

async function resolveTabId() {
  // E2E テストでは popup を通常タブとして開くため、対象タブを URL で渡せるようにしている。
  const fromQuery = new URLSearchParams(location.search).get('tabId');
  if (fromQuery) return Number(fromQuery);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

document.getElementById('open-list').addEventListener('click', async () => {
  await chrome.tabs.create({ url: LIST_URL });
  window.close();
});

async function load() {
  const editor = createPageEditor({ db: await PagemarkDb.open() });
  await editor.show(await resolveTabId());
}

load().catch((e) => {
  const notice = document.getElementById('notice');
  notice.textContent = e.message;
  notice.classList.add('error');
  notice.hidden = false;
});
