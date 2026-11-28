import { PagemarkDb } from '../lib/db.js';
import { createPageEditor } from '../popup/page-editor.js';
import { ALL, ROOT, filterBookmarks } from '../lib/bookmark-filter.js';
import { flattenTree } from '../lib/folder-tree.js';
import { compareTags } from '../lib/tags.js';
import { hostnameOf, normalizeUrl } from '../lib/url.js';
import { notifyDataChanged, sendMessage } from '../lib/messaging.js';
import { videosByBookmark, videoChip } from '../lib/video-view.js';
import { createPageVideos } from './page-videos.js';
import { createCardThumbs } from './card-thumbs.js';

const $ = (id) => document.getElementById(id);
const LIST_URL = chrome.runtime.getURL('pages/list.html');
// 数千件を一度に並べると開くたびに待たされるので、先頭から区切って出す。
const PAGE_SIZE = 200;

const state = {
  db: null,
  windowId: null,
  bookmarks: new Map(),
  folders: [],
  tags: [],
  tagNames: new Map(),
  folder: ALL,
  tagId: '',
  favOnly: false,
  query: '',
  searchIds: null,
  limit: PAGE_SIZE,
  currentKey: null,
  videos: new Map(),
  view: 'card',
  later: [],
};

let editor;
let pageVideos;
let cardThumbs;
let laterThumbs;

const TABS = ['page', 'bookmarks', 'videos', 'later'];
const TAB_KEY = 'pagemark.sidepanelTab';
const tabButtons = new Map(TABS.map((name) => [name, $(`tab-${name}`)]));

function selectTab(name, { focus = false } = {}) {
  for (const [tab, button] of tabButtons) {
    const selected = tab === name;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    $(`panel-${tab}`).hidden = !selected;
  }
  if (focus) tabButtons.get(name).focus();
  localStorage.setItem(TAB_KEY, name);
  pageVideos?.renderMark();
}

// 読み込みを待ってから決めると一瞬だけ別のタブが見えるので、保存の早い localStorage から最初に同期で決める。
selectTab(TABS.includes(localStorage.getItem(TAB_KEY)) ? localStorage.getItem(TAB_KEY) : 'page');

$('tabs').addEventListener('click', (event) => {
  const name = event.target.closest('[role="tab"]')?.dataset.tab;
  if (name) selectTab(name);
});
$('tabs').addEventListener('keydown', (event) => {
  const current = TABS.indexOf(event.target.closest('[role="tab"]')?.dataset.tab);
  if (current < 0) return;
  const next = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: TABS.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  selectTab(TABS[(next + TABS.length) % TABS.length], { focus: true });
});

function faviconUrl(pageUrl, size = 16) {
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', String(size));
  return url.href;
}

const VIEWS = ['card', 'list'];
const VIEW_KEY = 'pagemark.sidepanelBookmarkView';

function selectView(view) {
  state.view = view;
  $('sp-list').dataset.view = view;
  for (const v of VIEWS) $(`sp-view-${v}`).setAttribute('aria-pressed', String(v === view));
  localStorage.setItem(VIEW_KEY, view);
}

selectView(VIEWS.includes(localStorage.getItem(VIEW_KEY)) ? localStorage.getItem(VIEW_KEY) : 'card');

for (const v of VIEWS) {
  $(`sp-view-${v}`).addEventListener('click', () => {
    if (state.view === v) return;
    selectView(v);
    if (state.db) renderList();
  });
}

// E2E テストではサイドパネルを通常のタブとして開くため、追う対象のウィンドウを URL で渡せるようにしている。
async function resolveWindowId() {
  const fromQuery = new URLSearchParams(location.search).get('windowId');
  if (fromQuery) return Number(fromQuery);
  return (await chrome.windows.getCurrent()).id;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId: state.windowId });
  return tab ?? null;
}

// onActivated の tabId で問い合わせを省くだけでは、onUpdated や onAttached など同じ問い合わせを待つ他の経路が残るので、
// 待つ前のここでフォームを止める。
async function showActiveTab() {
  editor.lock();
  const tab = await activeTab();
  state.currentKey = normalizeUrl(tab?.url);
  markCurrent();
  await Promise.all([
    editor.show(tab?.id ?? null).catch((e) => editor.showNotice(e.message, true)),
    pageVideos.show(tab?.id ?? null).catch(() => {}),
  ]);
}


function renderFilters() {
  const folder = $('sp-folder');
  folder.replaceChildren(new Option('すべてのフォルダ', ALL), new Option('フォルダなし', ROOT));
  for (const { folder: f, depth } of flattenTree(state.folders)) folder.append(new Option(`${'　'.repeat(depth)}${f.name}`, f.id));
  if (![ALL, ROOT].includes(state.folder) && !state.folders.some((f) => f.id === state.folder)) state.folder = ALL;
  folder.value = state.folder;
  // 検索中はフォルダを問わない（一覧ページと同じ）ので、効いていない絞り込みに見えないよう止めておく。
  folder.disabled = Boolean(state.searchIds);

  const tag = $('sp-tag');
  tag.replaceChildren(new Option('すべてのタグ', ''));
  for (const t of state.tags) tag.append(new Option(`#${t.name}`, t.id));
  if (state.tagId && !state.tagNames.has(state.tagId)) state.tagId = '';
  tag.value = state.tagId;
  $('sp-fav').setAttribute('aria-pressed', String(state.favOnly));
}

function linkShell(entry, cls) {
  const li = document.createElement('li');
  li.className = cls;
  li.dataset.id = entry.id;
  li.dataset.url = entry.url;
  li.dataset.key = entry.key;
  const link = document.createElement('a');
  link.className = 'sp-link';
  link.href = entry.url;
  link.title = entry.url;
  const title = document.createElement('span');
  title.className = 'sp-title';
  title.textContent = entry.title;
  return { li, link, title };
}

function thumbBox() {
  const thumb = document.createElement('span');
  thumb.className = 'sp-thumb';
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  thumb.append(img);
  return { thumb, img };
}

function siteLine(entry) {
  const site = document.createElement('span');
  site.className = 'sp-sub';
  site.textContent = entry.siteName || hostnameOf(entry.url);
  return site;
}

function itemShell(bm, cls) {
  const { li, link, title } = linkShell(bm, cls);
  const star = document.createElement('button');
  star.type = 'button';
  star.className = 'star-toggle';
  star.textContent = '★';
  star.title = 'お気に入り';
  star.setAttribute('aria-label', `${bm.title}: お気に入り`);
  star.setAttribute('aria-pressed', String(bm.favorite));
  return { li, link, title, star };
}

function tagPills(bm) {
  const pills = [];
  for (const id of bm.tagIds) {
    const name = state.tagNames.get(id);
    if (!name) continue;
    const pill = document.createElement('span');
    pill.className = 'tag-pill';
    pill.textContent = `#${name}`;
    pills.push(pill);
  }
  return pills;
}

function cardFor(bm) {
  const { li, link, title, star } = itemShell(bm, 'sp-item sp-card');
  const { thumb, img } = thumbBox();
  if (state.videos.has(bm.id)) {
    const mark = document.createElement('span');
    mark.textContent = '▶';
    mark.setAttribute('aria-label', '動画あり');
    renderVideoMark(mark, bm.id);
    thumb.append(mark);
  }
  const tags = document.createElement('span');
  tags.className = 'sp-tags';
  tags.append(...tagPills(bm));
  link.append(thumb, title, siteLine(bm), tags);
  li.append(link, star);
  cardThumbs.attach(li, img, bm);
  return li;
}

function renderVideoMark(mark, bookmarkId) {
  const chip = videoChip(state.videos.get(bookmarkId));
  mark.className = `sp-video ${chip?.cls ?? ''}`;
  mark.title = chip?.text ?? '動画あり';
}

function rowFor(bm) {
  const { li, link, title, star } = itemShell(bm, 'sp-item');
  const icon = document.createElement('img');
  icon.src = faviconUrl(bm.url);
  icon.width = 16;
  icon.height = 16;
  icon.alt = '';
  icon.loading = 'lazy';
  const sub = document.createElement('span');
  sub.className = 'sp-sub';
  sub.textContent = bm.siteName || hostnameOf(bm.url);
  sub.append(...tagPills(bm));
  link.append(title, sub);
  li.append(icon, link, star);
  return li;
}

const LATER_ACTIONS = [
  ['seen', '見た', '見た（あとで見るから外す）'],
  ['move', 'ブックマークへ', 'ブックマークに移す'],
  ['dismiss', '×', '×（もう見ない）を付けて外す'],
];

function laterCardFor(item) {
  const { li, link, title } = linkShell(item, 'sp-item sp-card');
  const { thumb, img } = thumbBox();
  link.append(thumb, title, siteLine(item));
  const actions = document.createElement('div');
  actions.className = 'sp-actions';
  for (const [action, text, label] of LATER_ACTIONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `later-${action}`;
    button.dataset.action = action;
    button.textContent = text;
    button.title = label;
    button.setAttribute('aria-label', `${item.title}: ${label}`);
    actions.append(button);
  }
  li.append(link, actions);
  laterThumbs.attach(li, img, item);
  return li;
}

function renderLater() {
  laterThumbs.reset();
  $('later-list').replaceChildren(...state.later.map(laterCardFor));
  markCurrent();
  const count = state.later.length;
  $('later-count').textContent = count === 0 ? 'あとで見るページはありません' : `${count.toLocaleString()} 件（新しい順）`;
  $('later-mark').hidden = count === 0;
  $('later-mark').textContent = String(count);
}

async function reloadLater() {
  state.later = await state.db.listLater();
  renderLater();
}

function markCurrent() {
  for (const li of [...$('sp-list').children, ...$('later-list').children]) {
    if (li.dataset.key === state.currentKey) li.setAttribute('aria-current', 'page');
    else li.removeAttribute('aria-current');
  }
}

// 「さらに表示」では、出ている分を作り直さず続きだけを足す。カードは 1 枚ごとの組み立てが重く、作り直すと押すたびに待たされる。
function renderList({ from = 0 } = {}) {
  const view = filterBookmarks(state.bookmarks, {
    searchIds: state.searchIds,
    folder: state.folder,
    favOnly: state.favOnly,
    tagIds: state.tagId ? [state.tagId] : [],
  });
  if (from === 0) cardThumbs?.reset();
  const items = view.slice(from, state.limit).map(state.view === 'card' ? cardFor : rowFor);
  if (from === 0) $('sp-list').replaceChildren(...items);
  else $('sp-list').append(...items);
  markCurrent();
  $('sp-more').hidden = view.length <= state.limit;
  $('sp-count').textContent =
    view.length === 0
      ? state.searchIds
        ? '検索に一致するブックマークはありません'
        : '該当するブックマークはありません'
      : `${view.length.toLocaleString()} 件${state.searchIds ? '（全フォルダから検索）' : ''}`;
}

async function reloadList() {
  const [folders, tags, bookmarks, videos] = await Promise.all([
    state.db.listFolders(),
    state.db.listTags(),
    state.db.listBookmarks(),
    state.db.listVideos(),
  ]);
  state.folders = folders;
  state.tags = tags.sort(compareTags);
  state.tagNames = new Map(tags.map((t) => [t.id, t.name]));
  state.bookmarks = new Map(bookmarks.map((b) => [b.id, b]));
  state.videos = videosByBookmark(videos, state.bookmarks);
  if (state.query) await runSearch(state.query);
  renderFilters();
  renderList();
}


const worker = new Worker(new URL('../pages/search-worker.js', import.meta.url), { type: 'module' });
let searchSeq = 0;
const searchWaiters = new Map();
worker.onmessage = (event) => {
  searchWaiters.get(event.data.requestId)?.(event.data);
  searchWaiters.delete(event.data.requestId);
};

function runSearch(query) {
  const requestId = ++searchSeq;
  return new Promise((resolve) => {
    searchWaiters.set(requestId, (data) => {
      // 入力が続いている間の古い結果で一覧を書き換えない。
      if (requestId !== searchSeq || data.cancelled) return resolve(false);
      if (data.error) {
        $('sp-count').textContent = `検索できませんでした: ${data.error}`;
        return resolve(false);
      }
      state.searchIds = data.ids;
      return resolve(true);
    });
    worker.postMessage({ requestId, query });
  });
}

let searchTimer = 0;
$('sp-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const query = $('sp-search').value.trim();
    state.query = query;
    state.limit = PAGE_SIZE;
    if (!query) {
      searchSeq++;
      state.searchIds = null;
    } else if (!(await runSearch(query))) {
      return;
    }
    renderFilters();
    renderList();
  }, 150);
});

$('sp-folder').addEventListener('change', () => {
  state.folder = $('sp-folder').value;
  state.limit = PAGE_SIZE;
  renderList();
});
$('sp-tag').addEventListener('change', () => {
  state.tagId = $('sp-tag').value;
  state.limit = PAGE_SIZE;
  renderList();
});
$('sp-fav').addEventListener('click', () => {
  state.favOnly = !state.favOnly;
  state.limit = PAGE_SIZE;
  renderFilters();
  renderList();
});
$('sp-more').addEventListener('click', () => {
  const from = state.limit;
  state.limit += PAGE_SIZE;
  renderList({ from });
});

// サイドパネルの中でリンクをそのまま開くとパネル自体が別のページに変わってしまうため、タブ側で開く。
$('sp-list').addEventListener('click', async (event) => {
  const li = event.target.closest('.sp-item');
  if (!li) return;
  if (event.target.closest('.star-toggle')) {
    const bm = state.bookmarks.get(li.dataset.id);
    if (!bm) return;
    try {
      // 再読込の前に押された古い行で、置き換わった別ページを変えないよう、行に出ていた URL で照合する。
      const updated = await state.db.updateBookmark(bm.id, { favorite: !bm.favorite }, { expectedUrl: li.dataset.url });
      state.bookmarks.set(bm.id, updated);
      renderList();
      await notifyDataChanged();
      if (!editor.isDirty()) await showActiveTab();
    } catch (e) {
      $('sp-count').textContent = `お気に入りを変えられませんでした: ${e.message}`;
      await reloadList();
    }
    return;
  }
  await openFromCard(event, li);
});

async function openFromCard(event, li) {
  if (!event.target.closest('.sp-link')) return;
  event.preventDefault();
  const url = li.dataset.url;
  if (event.metaKey || event.ctrlKey || event.shiftKey) {
    await chrome.tabs.create({ url, windowId: state.windowId, active: !(event.metaKey || event.ctrlKey) });
    return;
  }
  const tab = await activeTab();
  if (tab) await chrome.tabs.update(tab.id, { url });
  else await chrome.tabs.create({ url, windowId: state.windowId });
}

// 中ボタンのクリックは click ではなく auxclick で届く。
async function openInBackground(event) {
  const li = event.target.closest('.sp-item');
  if (event.button !== 1 || !li || !event.target.closest('.sp-link')) return;
  event.preventDefault();
  await chrome.tabs.create({ url: li.dataset.url, windowId: state.windowId, active: false });
}
$('sp-list').addEventListener('auxclick', openInBackground);
$('later-list').addEventListener('auxclick', openInBackground);

function showLaterNotice(text, isError = false) {
  $('later-notice').textContent = text;
  $('later-notice').classList.toggle('error', isError);
  $('later-notice').hidden = !text;
}

// 再読込の前に押された古いカードで、置き換わった別ページを変えないよう、カードに出ていた URL で照合する。
async function runLaterAction(action, id, url) {
  if (action === 'seen') {
    await state.db.removeLater(id, { expectedUrl: url });
    return '見たページを外しました';
  }
  if (action === 'move') {
    const { status } = await state.db.moveLaterToBookmark(id, { expectedUrl: url });
    return status === 'created' ? 'ブックマークに移しました' : '登録済みのページだったので、あとで見るから外しました';
  }
  await sendMessage({ type: 'dismissLater', id, url });
  return '×を付けて外しました';
}

$('later-list').addEventListener('click', async (event) => {
  const li = event.target.closest('.sp-item');
  if (!li) return;
  const button = event.target.closest('button[data-action]');
  if (!button) {
    await openFromCard(event, li);
    return;
  }
  button.disabled = true;
  try {
    showLaterNotice(await runLaterAction(button.dataset.action, li.dataset.id, li.dataset.url));
  } catch (e) {
    showLaterNotice(`できませんでした: ${e.message}`, true);
  }
  // 自分が送った dataChanged は自分には届かないので、移した先のブックマークも自分で読み直す。
  await Promise.all([reloadList(), reloadLater()]);
  await notifyDataChanged();
});

$('open-list').addEventListener('click', async () => {
  const [existing] = await chrome.tabs.query({ url: LIST_URL, windowId: state.windowId });
  if (existing) await chrome.tabs.update(existing.id, { active: true });
  else await chrome.tabs.create({ url: LIST_URL, windowId: state.windowId });
});


// 一覧や popup・ショートカットでの変更を受けて描き直す。入力途中のフォームは、利用者の書きかけを消さないよう描き直さない。
let reloadTimer = 0;
let videosTimer = 0;
chrome.runtime.onMessage.addListener((message) => {
  // 進み具合は videosChanged を伴わずに頻繁に届くので、一覧を描き直さずに該当するカードの印だけを書き換える。
  if (message?.type === 'video:progress') {
    const video = [...state.videos.values()].flat().find((v) => v.id === message.id);
    if (!video) return;
    video.progress = message.progress;
    const mark = $('sp-list').querySelector(`.sp-card[data-id="${CSS.escape(video.bookmarkId)}"] .sp-video`);
    if (mark) renderVideoMark(mark, video.bookmarkId);
    return;
  }
  if (message?.type === 'videosChanged' && editor) {
    clearTimeout(videosTimer);
    videosTimer = setTimeout(async () => {
      state.videos = videosByBookmark(await state.db.listVideos(), state.bookmarks);
      renderList();
    }, 100);
    return;
  }
  if (message?.type !== 'dataChanged' || !editor) return;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    await Promise.all([reloadList(), reloadLater()]);
    if (!editor.isDirty()) await showActiveTab();
    else await Promise.all([editor.showRegisterNoticeOverDraft().catch(() => {}), pageVideos.render().catch(() => {}), editor.renderLater().catch(() => {})]);
  }, 100);
});

chrome.tabs.onActivated.addListener(({ windowId }) => {
  if (editor && windowId === state.windowId) showActiveTab();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!editor || tabId !== editor.tabId) return;
  if (changeInfo.title && !changeInfo.url && !changeInfo.status) {
    if (!editor.isDirty()) $('page-title').textContent = changeInfo.title;
    return;
  }
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  // 同じページの読み込み完了（クエリやハッシュだけの変化を含む）で書きかけのフォームを捨てない。
  if (editor.isDirty() && normalizeUrl(tab.url) === editor.pageKey) return;
  showActiveTab();
});

// 別のウィンドウのタブが閉じられたり移されたりして、追っているタブがこのウィンドウから外れたとき。
chrome.tabs.onDetached.addListener((_tabId, info) => {
  if (editor && info.oldWindowId === state.windowId) showActiveTab();
});
chrome.tabs.onAttached.addListener((_tabId, info) => {
  if (editor && info.newWindowId === state.windowId) showActiveTab();
});

async function boot() {
  state.db = await PagemarkDb.open();
  state.windowId = await resolveWindowId();
  pageVideos = createPageVideos({ db: state.db });
  cardThumbs = createCardThumbs({ getThumb: (id) => state.db.getThumb(id), fallbackUrl: (url) => faviconUrl(url, 64) });
  laterThumbs = createCardThumbs({ getThumb: (id) => state.db.getLaterThumb(id), fallbackUrl: (url) => faviconUrl(url, 64) });
  // ショートカットで登録して開いたパネルが前回のタブのままだと、登録できたのか見えない。
  editor = createPageEditor({ db: state.db, onChange: () => reloadList(), onRegisterNotice: () => selectTab('page') });
  await Promise.all([reloadList(), reloadLater(), showActiveTab()]);
  document.body.dataset.ready = 'true';
}

boot().catch((e) => {
  selectTab('page');
  $('notice').hidden = false;
  $('notice').classList.add('error');
  $('notice').textContent = `読み込めませんでした: ${e.message}`;
});
