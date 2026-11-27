import { PagemarkDb } from '../lib/db.js';
import { flattenTree } from '../lib/folder-tree.js';
import { hostnameOf } from '../lib/url.js';
import { formatDateTime } from '../lib/badge.js';
import { linkStatusLabel } from '../lib/link-status.js';
import { sendMessage, notifyDataChanged } from '../lib/messaging.js';

const $ = (id) => document.getElementById(id);
const LIST_URL = chrome.runtime.getURL('pages/list.html');

const state = { tabId: null, page: null, bookmark: null, favorite: false, thumbUrl: null };
let db;

async function resolveTabId() {
  // E2E テストでは popup を通常タブとして開くため、対象タブを URL で渡せるようにしている。
  const fromQuery = new URLSearchParams(location.search).get('tabId');
  if (fromQuery) return Number(fromQuery);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

function showNotice(text, isError = false) {
  const el = $('notice');
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.hidden = !text;
}

function renderVisit(visits) {
  const el = $('visit');
  if (visits.count > 0) {
    el.textContent = `前に ${visits.count} 回見ています（前回 ${formatDateTime(visits.lastVisitTime)}）`;
    el.classList.add('seen');
  } else {
    el.textContent = '初めて見るページです';
    el.classList.remove('seen');
  }
  el.dataset.count = String(visits.count);
}

async function renderFolders(selectedId) {
  const select = $('folder');
  select.replaceChildren(new Option('（フォルダなし）', ''));
  for (const { folder, depth } of flattenTree(await db.listFolders())) {
    select.append(new Option(`${'　'.repeat(depth)}${folder.name}`, folder.id));
  }
  select.value = selectedId ?? '';
}

function setFavorite(on) {
  state.favorite = on;
  $('favorite').setAttribute('aria-pressed', String(on));
}

async function renderForm() {
  const bm = state.bookmark;
  $('form').hidden = false;
  $('title').value = bm ? bm.title : state.page.title;
  await renderFolders(bm?.folderId ?? null);
  setFavorite(bm ? bm.favorite : false);
  $('submit').textContent = bm ? '保存' : '登録';
  $('delete').hidden = !bm;
  $('form').dataset.mode = bm ? 'edit' : 'create';

  if (state.thumbUrl) URL.revokeObjectURL(state.thumbUrl);
  state.thumbUrl = null;
  const thumb = bm ? await db.getThumb(bm.id) : null;
  $('thumb').hidden = !thumb?.blob;
  if (thumb?.blob) {
    state.thumbUrl = URL.createObjectURL(thumb.blob);
    $('thumb').src = state.thumbUrl;
  }

  const meta = $('meta');
  meta.replaceChildren();
  if (bm) {
    meta.append(`登録 ${formatDateTime(bm.createdAt)} `);
    const label = linkStatusLabel(await db.getLinkCheck(bm.id));
    const chip = document.createElement('span');
    chip.className = `link-status ${label.cls}`;
    chip.textContent = label.text;
    chip.title = label.title;
    meta.append(chip);
  }
}

async function load() {
  db = await PagemarkDb.open();
  state.tabId = await resolveTabId();
  if (state.tabId === null) {
    showNotice('対象のタブが見つかりません', true);
    return;
  }
  const page = await sendMessage({ type: 'getPageState', tabId: state.tabId });
  state.page = page;
  $('page-title').textContent = page.title || page.url;
  $('page-host').textContent = hostnameOf(page.url);
  if (page.url) {
    const fav = new URL(chrome.runtime.getURL('/_favicon/'));
    fav.searchParams.set('pageUrl', page.url);
    fav.searchParams.set('size', '32');
    $('favicon').src = fav.href;
  }
  if (!page.supported) {
    $('visit').hidden = true;
    $('unsupported').hidden = false;
    return;
  }
  renderVisit(page.visits);
  state.bookmark = page.bookmark;

  const raw = await sendMessage({ type: 'takeNotice', tabId: state.tabId });
  // ショートカット直後に popup を開けなかった場合の知らせが、後で別のページを開いたときに出ないようにする。
  const notice = raw && raw.bookmarkId === page.bookmark?.id && Date.now() - raw.at < 60_000 ? raw : null;
  if (notice?.status === 'created') showNotice('登録しました。必要ならフォルダやタイトルを直してください。');
  else if (notice?.status === 'exists' || page.bookmark) showNotice('登録済みのページです。内容を編集できます。');
  await renderForm();
}

async function submit(event) {
  event.preventDefault();
  const button = $('submit');
  button.disabled = true;
  const folderId = $('folder').value || null;
  const title = $('title').value;
  try {
    if (state.bookmark) {
      // popup を開いている間に一覧で変えた項目を古い値で書き戻さないよう、ここで変えた項目だけを保存する。
      const shown = state.bookmark;
      const patch = {};
      if (title !== shown.title) patch.title = title;
      if (folderId !== (shown.folderId ?? null)) patch.folderId = folderId;
      if (state.favorite !== shown.favorite) patch.favorite = state.favorite;
      state.bookmark = Object.keys(patch).length
        ? await db.updateBookmark(shown.id, patch, { expectedUrl: shown.url })
        : shown;
      showNotice('保存しました');
    } else {
      button.textContent = '登録中…';
      const result = await sendMessage({ type: 'register', tabId: state.tabId, expectedKey: state.page.key, title, folderId, favorite: state.favorite });
      state.bookmark = result.bookmark;
      showNotice(result.status === 'created' ? '登録しました' : '登録済みのページです。内容を編集できます。');
    }
    await notifyDataChanged();
    await renderForm();
  } catch (e) {
    showNotice(e.message, true);
    $('submit').textContent = state.bookmark ? '保存' : '登録';
  } finally {
    button.disabled = false;
  }
}

let deleteArmedUntil = 0;

// action popup ではネイティブの confirm() が環境によって出なかったり popup ごと閉じたりするため、2 度押しで確かめる。
async function remove() {
  if (!state.bookmark) return;
  if (Date.now() > deleteArmedUntil) {
    deleteArmedUntil = Date.now() + 4000;
    $('delete').textContent = 'もう一度押すと削除';
    setTimeout(() => {
      if (Date.now() > deleteArmedUntil) $('delete').textContent = '削除';
    }, 4100);
    return;
  }
  deleteArmedUntil = 0;
  $('delete').textContent = '削除';
  try {
    await db.deleteBookmark(state.bookmark.id, { expectedUrl: state.bookmark.url });
    state.bookmark = null;
    await notifyDataChanged();
    showNotice('削除しました');
    await renderForm();
  } catch (e) {
    showNotice(e.message, true);
  }
}

$('form').addEventListener('submit', submit);
$('favorite').addEventListener('click', () => setFavorite(!state.favorite));
$('delete').addEventListener('click', remove);
$('open-list').addEventListener('click', async () => {
  await chrome.tabs.create({ url: LIST_URL });
  window.close();
});

load().catch((e) => showNotice(e.message, true));
