import { PagemarkDb } from '../lib/db.js';
import { childrenMap, flattenTree, canMoveFolder } from '../lib/folder-tree.js';
import { hostnameOf } from '../lib/url.js';
import { formatDateTime } from '../lib/badge.js';
import { checkLink, isFresh, linkStatusLabel } from '../lib/link-status.js';
import { LinkCheckQueue } from '../lib/link-queue.js';
import { VirtualGrid } from '../lib/virtual-grid.js';
import { notifyDataChanged, sendMessage } from '../lib/messaging.js';
import { setupTransfer } from './transfer-ui.js';
import { setupDismissed } from './dismissed-ui.js';
import { ALL, ROOT, filterBookmarks, tagCounts } from '../lib/bookmark-filter.js';
import { TagInput } from '../lib/tag-input.js';
import { compareTags, tagChanges } from '../lib/tags.js';
import { isActive } from '../lib/video-status.js';
import {
  videosByBookmark,
  videoChip,
  videoRow,
  applyProgress,
  runVideoAction,
  videoFolderState,
  renderPermissionBanner,
  chooseVideoFolder,
  DEFAULT_VIDEO_DIR,
} from '../lib/video-view.js';

const DRAG_FOLDER = 'application/x-pagemark-folder';
const DRAG_BOOKMARK = 'application/x-pagemark-bookmark';
const THUMB_CACHE_LIMIT = 400;
const EXPANDED_KEY = 'pagemark.expanded';

const $ = (id) => document.getElementById(id);

const state = {
  db: null,
  folders: [],
  tags: [],
  tagNames: new Map(),
  tagFilter: [],
  bookmarks: new Map(),
  links: new Map(),
  pending: new Set(),
  selected: ALL,
  favOnly: false,
  query: '',
  searchIds: null,
  view: [],
  expanded: loadExpanded(),
  videoList: [],
  videos: new Map(),
  videoOnly: false,
  later: [],
  laterById: new Map(),
  laterView: false,
};

let dragging = null;

function loadExpanded() {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}

function saveExpanded() {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...state.expanded]));
  } catch {
    // 保存できない環境（プライベートウィンドウなど）では開閉状態を覚えないだけでよい。
  }
}

function faviconUrl(pageUrl, size = 32) {
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', String(size));
  return url.href;
}

function setStatus(text) {
  $('status').textContent = text;
}


const thumbCache = new Map();
const thumbGeneration = new Map();
const thumbLoading = new Map();

// ブックマークとあとで見るの ID はどちらも UUID で重ならないので、画像の URL は 1 つのキャッシュで持つ。
async function thumbUrlFor(id, load) {
  if (thumbCache.has(id)) {
    const url = thumbCache.get(id);
    thumbCache.delete(id);
    thumbCache.set(id, url);
    return url;
  }
  if (!thumbLoading.has(id)) {
    const pending = load(id)
      .then((thumb) => {
        // 読み込み中に消された・差し替えられたブックマークの URL を残すと、解放されないまま古い画像が出る。
        if (thumbLoading.get(id) !== pending) return null;
        const url = thumb?.blob ? URL.createObjectURL(thumb.blob) : null;
        thumbCache.set(id, url);
        evictThumbs();
        return url;
      })
      .finally(() => {
        if (thumbLoading.get(id) === pending) thumbLoading.delete(id);
      });
    thumbLoading.set(id, pending);
  }
  return thumbLoading.get(id);
}

function evictThumbs() {
  if (thumbCache.size <= THUMB_CACHE_LIMIT) return;
  for (const [id, url] of thumbCache) {
    if (thumbCache.size <= THUMB_CACHE_LIMIT) break;
    if (grid.nodes.has(id)) continue;
    if (url) URL.revokeObjectURL(url);
    thumbCache.delete(id);
  }
}

function dropThumb(id) {
  thumbGeneration.set(id, (thumbGeneration.get(id) ?? 0) + 1);
  thumbLoading.delete(id);
  const url = thumbCache.get(id);
  if (url) URL.revokeObjectURL(url);
  thumbCache.delete(id);
}

function toolButton(action, text, title) {
  const button = document.createElement('button');
  button.type = 'button';
  button.title = title;
  button.textContent = text;
  button.dataset.action = action;
  button.setAttribute('aria-label', title);
  return button;
}

function cardSkeleton(id, tools) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.id = id;

  const thumb = document.createElement('a');
  thumb.className = 'thumb';
  thumb.target = '_blank';
  thumb.rel = 'noopener noreferrer';
  thumb.draggable = false;
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  const chip = document.createElement('span');
  chip.className = 'video-chip';
  chip.hidden = true;
  thumb.append(img, chip);

  const body = document.createElement('div');
  body.className = 'body';
  const title = document.createElement('a');
  title.className = 'title';
  title.target = '_blank';
  title.rel = 'noopener noreferrer';
  title.draggable = false;
  const tags = document.createElement('div');
  tags.className = 'tags';
  const site = document.createElement('div');
  site.className = 'site';
  const siteIcon = document.createElement('img');
  siteIcon.width = 16;
  siteIcon.height = 16;
  siteIcon.alt = '';
  const siteName = document.createElement('span');
  site.append(siteIcon, siteName);
  const meta = document.createElement('div');
  meta.className = 'meta';
  const time = document.createElement('time');
  const link = document.createElement('span');
  link.className = 'link-status';
  meta.append(time, link);
  body.append(title, site, tags, meta);

  const toolBox = document.createElement('div');
  toolBox.className = 'tools';
  toolBox.append(...tools);

  card.append(thumb, body, toolBox);
  return card;
}

function paintCard(card, entry, { dateLabel, loadThumb }) {
  card.dataset.url = entry.url;
  const [thumbLink, body] = card.children;
  thumbLink.href = entry.url;
  const title = body.querySelector('.title');
  title.href = entry.url;
  title.textContent = entry.title;
  title.title = entry.title;
  const [siteIcon, siteName] = body.querySelector('.site').children;
  if (siteIcon.dataset.url !== entry.url) {
    siteIcon.src = faviconUrl(entry.url, 16);
    siteIcon.dataset.url = entry.url;
  }
  siteName.textContent = entry.siteName || hostnameOf(entry.url);
  const time = body.querySelector('time');
  time.dateTime = new Date(entry.createdAt).toISOString();
  time.textContent = `${dateLabel} ${formatDateTime(entry.createdAt).slice(0, 10)}`;

  const img = thumbLink.querySelector('img');
  const thumbKey = `${entry.id}:${entry.thumbKind}:${thumbGeneration.get(entry.id) ?? 0}`;
  if (card.dataset.thumbFor !== thumbKey) {
    card.dataset.thumbFor = thumbKey;
    img.removeAttribute('src');
    img.className = '';
    thumbUrlFor(entry.id, loadThumb).then((url) => {
      if (card.dataset.thumbFor !== thumbKey) return;
      if (url) {
        img.className = entry.thumbKind === 'favicon' ? 'icon' : 'cover';
        img.src = url;
      } else {
        img.className = 'icon';
        img.src = faviconUrl(entry.url, 64);
      }
    });
  }
}

function createBookmarkCard(item) {
  const star = toolButton('star', '★', 'お気に入り');
  star.className = 'star-toggle';
  const card = cardSkeleton(item.id, [star, toolButton('edit', '⋯', '編集')]);
  card.draggable = true;
  return card;
}

function updateBookmarkCard(card, item) {
  const bm = state.bookmarks.get(item.id);
  if (!bm) return;
  paintCard(card, bm, { dateLabel: '登録', loadThumb: (id) => state.db.getThumb(id) });
  const [thumbLink, body, tools] = card.children;
  const tagLine = body.querySelector('.tags');
  const names = bm.tagIds.map((id) => state.tagNames.get(id)).filter(Boolean);
  tagLine.textContent = names.map((n) => `#${n}`).join(' ');
  tagLine.title = names.join('、');
  const label = linkStatusLabel(state.pending.has(bm.id) ? { state: 'pending' } : state.links.get(bm.id));
  const chip = body.querySelector('.link-status');
  chip.className = `link-status ${label.cls}`;
  chip.textContent = label.text;
  chip.title = label.title;
  card.dataset.link = label.cls;
  const star = tools.querySelector('[data-action="star"]');
  star.setAttribute('aria-pressed', String(bm.favorite));
  const videoMark = videoChip(state.videos.get(bm.id));
  const videoEl = thumbLink.querySelector('.video-chip');
  videoEl.hidden = !videoMark;
  videoEl.textContent = videoMark?.text ?? '';
  videoEl.className = `video-chip ${videoMark?.cls ?? ''}`;
}

function createLaterCard(item) {
  const card = cardSkeleton(item.id, [
    toolButton('seen', '見た', '見た（あとで見るから外す）'),
    toolButton('move', 'ブックマークへ', 'ブックマークに移す'),
    toolButton('dismiss', '×', '×（もう見ない）を付けて外す'),
  ]);
  // リンクの確認はブックマークにだけ行うので、空の印を残さない。
  card.querySelector('.link-status').remove();
  return card;
}

function updateLaterCard(card, item) {
  const entry = state.laterById.get(item.id);
  if (entry) paintCard(card, entry, { dateLabel: '追加', loadThumb: (id) => state.db.getLaterThumb(id) });
}

const CARD_KINDS = {
  bookmark: { create: createBookmarkCard, update: updateBookmarkCard },
  later: { create: createLaterCard, update: updateLaterCard },
};

const grid = new VirtualGrid($('grid'), {
  createCard: (item) => CARD_KINDS[item.kind].create(item),
  updateCard: (card, item) => CARD_KINDS[item.kind].update(card, item),
  onRemove: () => {},
  onVisible: (visible) => scheduleLinkChecks(visible),
});


const linkQueue = new LinkCheckQueue({
  check: (item) => checkLink(item.url),
  onStart: (item) => {
    state.pending.add(item.id);
    grid.refresh(item.id);
    if (editState.id === item.id && $('edit-dialog').open) renderEditLink(item.id);
  },
  onResult: async (item, result) => {
    if (result) {
      try {
        const saved = await state.db.putLinkCheck(item.id, result, item.url);
        if (saved) state.links.set(item.id, saved);
        else requeueCurrent(item.id);
      } catch (e) {
        setStatus(`リンクの確認結果を保存できませんでした: ${e.message}`);
      }
    }
    state.pending.delete(item.id);
    grid.refresh(item.id);
    if (editState.id === item.id && $('edit-dialog').open) renderEditLink(item.id);
  },
});

// 確認中に URL が差し替わった項目は、スクロールなどで再描画されるまで待つと「未確認」のまま残る。
// 結果処理の中ではまだ同じ ID が実行中扱いで新しい URL を受け付けないため、実行枠が空いてから並べ直す。
function requeueCurrent(id) {
  linkQueue.forget(id);
  setTimeout(() => {
    const bm = state.bookmarks.get(id);
    if (bm && needsCheck(id)) linkQueue.prioritize([{ id, url: bm.url }]);
  }, 0);
}

function needsCheck(id) {
  return state.bookmarks.has(id) && !isFresh(state.links.get(id));
}

function scheduleLinkChecks(visible) {
  const items = visible.filter((it) => needsCheck(it.id)).map((it) => ({ id: it.id, url: state.bookmarks.get(it.id).url }));
  if (items.length > 0) linkQueue.prioritize(items);
}

function enqueueRemainingChecks() {
  linkQueue.enqueue(
    state.view.filter((it) => needsCheck(it.id)).map((it) => ({ id: it.id, url: state.bookmarks.get(it.id).url })),
  );
}


function computeView() {
  if (state.laterView) return state.later.map((l) => ({ id: l.id, kind: 'later' }));
  return filterBookmarks(state.bookmarks, {
    searchIds: state.searchIds,
    folder: state.selected,
    favOnly: state.favOnly,
    tagIds: state.tagFilter,
    onlyIds: state.videoOnly ? new Set(state.videos.keys()) : null,
  }).map((b) => ({ id: b.id, kind: 'bookmark' }));
}

// あとで見るはフォルダや絞り込みと組み合わせないので、ブックマークの絞り込みを変えたらブックマークの表示に戻す。
function leaveLater() {
  if (!state.laterView) return;
  state.laterView = false;
  renderLaterToggle();
  renderTree();
}

function renderLaterToggle() {
  $('later-filter').setAttribute('aria-pressed', String(state.laterView));
  $('later-count').textContent = String(state.later.length);
}

function renderView({ resetScroll = false } = {}) {
  state.view = computeView();
  grid.setItems(state.view, { resetScroll });
  const empty = $('empty');
  empty.hidden = state.view.length > 0;
  if (state.laterView) {
    empty.textContent = 'あとで見るページはありません';
    setStatus(`${state.view.length.toLocaleString()} 件（あとで見る・新しい順）`);
    return;
  }
  if (state.view.length === 0) {
    empty.textContent = state.searchIds
      ? '検索に一致するブックマークはありません'
      : state.videoOnly
        ? '動画を保存したブックマークはありません'
        : state.tagFilter.length > 0
        ? '選んだタグがすべて付いたブックマークはありません'
        : state.favOnly
          ? 'お気に入りはまだありません'
          : 'ブックマークはまだありません';
  }
  const where = [];
  if (state.searchIds) where.push('全フォルダから検索');
  if (state.tagFilter.length > 0) where.push(`タグ: ${state.tagFilter.map((id) => state.tagNames.get(id)).join('・')}`);
  if (state.videoOnly) where.push('動画あり');
  setStatus(`${state.view.length.toLocaleString()} 件${where.length ? `（${where.join('、')}）` : ''}`);
  enqueueRemainingChecks();
}


function folderCounts() {
  const counts = new Map();
  for (const b of state.bookmarks.values()) {
    const key = b.folderId ?? ROOT;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function treeRow({ id, name, count, depth = 0, hasChildren = false, folder = null }) {
  const li = document.createElement('li');
  li.role = 'none';
  const row = document.createElement('div');
  row.className = 'node-row';
  row.role = 'treeitem';
  row.tabIndex = 0;
  row.dataset.id = id;
  row.setAttribute('aria-level', String(depth + 1));
  row.setAttribute('aria-selected', String(!state.laterView && state.selected === id));
  if (folder) row.draggable = true;
  if (folder && hasChildren) row.setAttribute('aria-expanded', String(state.expanded.has(id)));
  const twisty = document.createElement('span');
  twisty.className = 'twisty';
  twisty.dataset.action = 'toggle';
  twisty.textContent = hasChildren ? (state.expanded.has(id) ? '▼' : '▶') : '';
  const label = document.createElement('span');
  label.className = 'name';
  label.textContent = name;
  const c = document.createElement('span');
  c.className = 'count';
  c.textContent = count ? String(count) : '';
  row.append(twisty, label, c);
  if (folder) {
    const actions = document.createElement('span');
    actions.className = 'node-actions';
    for (const [action, text, title] of [
      ['add', '＋', 'サブフォルダを作る'],
      ['rename', '✎', '名前を変える'],
      ['delete', '🗑', '削除'],
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.action = action;
      b.textContent = text;
      b.title = title;
      b.setAttribute('aria-label', `${folder.name}: ${title}`);
      actions.append(b);
    }
    row.append(actions);
  }
  li.append(row);
  return li;
}

function renderTree() {
  const tree = $('tree');
  const counts = folderCounts();
  const children = childrenMap(state.folders);
  tree.replaceChildren(
    treeRow({ id: ALL, name: 'すべて', count: state.bookmarks.size }),
    treeRow({ id: ROOT, name: 'フォルダなし', count: counts.get(ROOT) ?? 0 }),
  );
  const sep = document.createElement('li');
  sep.className = 'tree-sep';
  sep.role = 'separator';
  tree.append(sep);
  const build = (parentId, container, depth) => {
    for (const folder of children.get(parentId) ?? []) {
      const kids = children.get(folder.id) ?? [];
      const li = treeRow({ id: folder.id, name: folder.name, count: counts.get(folder.id) ?? 0, depth, hasChildren: kids.length > 0, folder });
      if (kids.length > 0 && state.expanded.has(folder.id)) {
        const ul = document.createElement('ul');
        ul.role = 'group';
        build(folder.id, ul, depth + 1);
        li.append(ul);
      }
      container.append(li);
    }
  };
  build(null, tree, 0);
}

function select(id) {
  state.selected = id;
  leaveLater();
  clearTimeout(searchTimer);
  if (state.query || state.searchIds || $('search').value) {
    searchSeq++;
    $('search').value = '';
    state.query = '';
    state.searchIds = null;
  }
  renderTree();
  renderView({ resetScroll: true });
}

function expandTo(folderId) {
  const byId = new Map(state.folders.map((f) => [f.id, f]));
  let cur = byId.get(folderId);
  const seen = new Set();
  while (cur?.parentId && !seen.has(cur.id)) {
    seen.add(cur.id);
    state.expanded.add(cur.parentId);
    cur = byId.get(cur.parentId);
  }
  saveExpanded();
}

async function reloadData() {
  const [folders, tags, bookmarks, links, later] = await Promise.all([
    state.db.listFolders(),
    state.db.listTags(),
    state.db.listBookmarks(),
    state.db.listLinkChecks(),
    state.db.listLater(),
  ]);
  const previousLater = state.laterById;
  state.later = later;
  state.laterById = new Map(later.map((l) => [l.id, l]));
  for (const [id, old] of previousLater) {
    const now = state.laterById.get(id);
    if (!now || now.updatedAt !== old.updatedAt || now.url !== old.url) dropThumb(id);
  }
  renderLaterToggle();
  state.folders = folders;
  state.tags = tags.sort(compareTags);
  state.tagNames = new Map(tags.map((t) => [t.id, t.name]));
  // 別の画面で消された・統合されたタグで絞り込んだままだと、何も出ない理由が分からなくなる。
  state.tagFilter = state.tagFilter.filter((id) => state.tagNames.has(id));
  editTags.setAvailable(state.tags);
  const previous = state.bookmarks;
  state.bookmarks = new Map(bookmarks.map((b) => [b.id, b]));
  for (const [id, old] of previous) {
    const now = state.bookmarks.get(id);
    if (!now || ['thumbKind', 'url', 'createdAt', 'updatedAt'].some((k) => now[k] !== old[k])) dropThumb(id);
  }
  state.links = new Map(links.map((l) => [l.id, l]));
  // 置き換え読み込みなどで確認結果が消えた項目は、一覧を開き直さなくても確かめ直す。
  for (const id of state.bookmarks.keys()) if (!isFresh(state.links.get(id))) linkQueue.forget(id);
  linkQueue.retain((item) => state.bookmarks.get(item.id)?.url === item.url);
  if (state.selected !== ALL && state.selected !== ROOT && !folders.some((f) => f.id === state.selected)) {
    state.selected = ALL;
  }
  if (state.query) await runSearch(state.query);
  renderTree();
  renderTagFilter();
  if ($('tags-dialog').open) renderTagManager();
  await reloadVideos({ render: false });
  renderView();
  grid.refreshAll();
}

// 動画の記録だけが変わったとき（保存の進み具合・完了）は、ブックマーク全体を読み直さずに描き直す。
async function reloadVideos({ render = true } = {}) {
  const [list, folder] = await Promise.all([state.db.listVideos(), videoFolderState(state.db)]);
  state.videoList = list;
  state.videos = videosByBookmark(list, state.bookmarks);
  $('video-count').textContent = String(state.videos.size);
  $('video-filter').setAttribute('aria-pressed', String(state.videoOnly));
  const active = [...state.videos.values()].flat().filter(isActive).length;
  $('video-saving').hidden = active === 0;
  $('video-saving').textContent = `保存中・保存待ち ${active} 件`;
  renderPermissionBanner($('video-permission'), folder, { db: state.db, onChange: () => reloadVideos() });
  if ($('edit-dialog').open) renderEditVideos();
  if (!render) return;
  if (state.videoOnly) renderView();
  grid.refreshAll();
}

async function afterMutation() {
  await reloadData();
  await notifyDataChanged();
}


function confirmDialog(title, message, okLabel = '削除する') {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-ok').textContent = okLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

function promptFolderName(title, initial = '') {
  const dialog = $('folder-dialog');
  $('folder-dialog-title').textContent = title;
  $('folder-name').value = initial;
  dialog.returnValue = '';
  dialog.showModal();
  $('folder-name').select();
  return new Promise((resolve) => {
    dialog.addEventListener(
      'close',
      () => resolve(dialog.returnValue === 'ok' ? $('folder-name').value.trim() || null : null),
      { once: true },
    );
  });
}
$('folder-cancel').addEventListener('click', () => $('folder-dialog').close('cancel'));

function fillFolderSelect(select, selectedId) {
  select.replaceChildren(new Option('（フォルダなし）', ''));
  for (const { folder, depth } of flattenTree(state.folders)) {
    select.append(new Option(`${'　'.repeat(depth)}${folder.name}`, folder.id));
  }
  select.value = selectedId ?? '';
}

const editState = { id: null, favorite: false };
const editTags = new TagInput($('edit-tags'));

function renderEditLink(id) {
  const label = linkStatusLabel(state.pending.has(id) ? { state: 'pending' } : state.links.get(id));
  const el = $('edit-link');
  el.className = `link-status ${label.cls}`;
  el.textContent = label.text;
  el.title = label.title;
}

function openEdit(id) {
  const bm = state.bookmarks.get(id);
  if (!bm) return;
  editState.id = id;
  editState.url = bm.url;
  editState.favorite = bm.favorite;
  editState.shownTags = bm.tagIds.filter((t) => state.tagNames.has(t)).map((id) => ({ id, name: state.tagNames.get(id) }));
  editState.initial = { title: bm.title, folderId: bm.folderId ?? null, favorite: bm.favorite };
  editTags.names = editState.shownTags.map((t) => t.name);
  $('edit-url').href = bm.url;
  $('edit-url').textContent = bm.url;
  $('edit-title').value = bm.title;
  $('edit-title').defaultValue = bm.title;
  fillFolderSelect($('edit-folder'), bm.folderId);
  $('edit-favorite').setAttribute('aria-pressed', String(bm.favorite));
  $('edit-meta').textContent = `登録 ${formatDateTime(bm.createdAt)}`;
  renderEditLink(id);
  renderEditVideos();
  $('edit-dialog').returnValue = '';
  $('edit-dialog').showModal();
}

function renderEditVideos() {
  const videos = state.videos.get(editState.id) ?? [];
  $('edit-videos-field').hidden = videos.length === 0;
  $('edit-videos').replaceChildren(...videos.map((v) => videoRow(v)));
}

$('edit-videos').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-video-action]');
  const video = state.videoList.find((v) => v.id === button?.closest('.video-row')?.dataset.videoId);
  if (!video) return;
  try {
    await runVideoAction(button.dataset.videoAction, video, { db: state.db });
  } catch (e) {
    setStatus(`動画の操作ができませんでした: ${e.message}`);
  }
  await reloadVideos();
});

$('edit-favorite').addEventListener('click', () => {
  editState.favorite = !editState.favorite;
  $('edit-favorite').setAttribute('aria-pressed', String(editState.favorite));
});
$('edit-cancel').addEventListener('click', () => $('edit-dialog').close('cancel'));
$('edit-recheck').addEventListener('click', async () => {
  const bm = state.bookmarks.get(editState.id);
  if (!bm) return;
  linkQueue.forget(bm.id);
  linkQueue.prioritize([{ id: bm.id, url: bm.url }]);
  renderEditLink(bm.id);
});
$('edit-delete').addEventListener('click', async () => {
  const current = state.bookmarks.get(editState.id);
  if (!current) return;
  // 確認文と照合には、ダイアログに出していたページを使う（再読込で差し替わった項目を消さない）。
  const bm = { ...current, url: editState.url, title: $('edit-title').defaultValue || current.title };
  $('edit-dialog').close('cancel');
  if (!(await confirmDialog('ブックマークを削除', `「${bm.title}」を削除します。元に戻せません。`))) return;
  try {
    await state.db.deleteBookmark(bm.id, { expectedUrl: bm.url });
    dropThumb(bm.id);
    await afterMutation();
  } catch (e) {
    setStatus(`削除できませんでした: ${e.message}`);
  }
});
$('edit-dialog').addEventListener('close', async () => {
  if ($('edit-dialog').returnValue !== 'save' || !editState.id) return;
  try {
    // 開いている間に別の画面で変わった項目を古い値で書き戻さないよう、ここで変えた項目だけを保存する。
    const patch = {};
    if ($('edit-title').value !== editState.initial.title) patch.title = $('edit-title').value;
    if (($('edit-folder').value || null) !== editState.initial.folderId) patch.folderId = $('edit-folder').value || null;
    if (editState.favorite !== editState.initial.favorite) patch.favorite = editState.favorite;
    const tags = tagChanges(editState.shownTags, editTags.names);
    if (tags) patch.tags = tags;
    if (Object.keys(patch).length === 0) return;
    await state.db.updateBookmark(editState.id, patch, { expectedUrl: editState.url });
    await afterMutation();
  } catch (e) {
    setStatus(`保存できませんでした: ${e.message}`);
    await reloadData();
  }
});


async function createFolder(parentId) {
  const name = await promptFolderName(parentId ? 'サブフォルダを作る' : 'フォルダを作る');
  if (!name) return;
  const folder = await state.db.createFolder({ name, parentId });
  if (parentId) {
    state.expanded.add(parentId);
    saveExpanded();
  }
  await afterMutation();
  select(folder.id);
}

async function renameFolder(id) {
  const folder = state.folders.find((f) => f.id === id);
  if (!folder) return;
  const name = await promptFolderName('名前を変える', folder.name);
  if (!name || name === folder.name) return;
  await state.db.renameFolder(id, name);
  await afterMutation();
}

async function deleteFolder(id) {
  let result = null;
  let changed = false;
  while (!result) {
    const folder = state.folders.find((f) => f.id === id);
    if (!folder) return;
    const stats = await state.db.folderStats(id);
    const parts = [];
    if (stats.subfolderCount > 0) parts.push(`サブフォルダ ${stats.subfolderCount} 個`);
    parts.push(`ブックマーク ${stats.bookmarkCount} 件`);
    const lead = changed ? '確認の後でフォルダの中身が変わりました。件数を確かめ直してください。\n' : '';
    const ok = await confirmDialog(
      'フォルダを削除',
      `${lead}フォルダ「${folder.name}」を削除します。中の${parts.join('と')}も一緒に削除され、元に戻せません。`,
    );
    if (!ok) return;
    try {
      result = await state.db.deleteFolder(id, stats);
    } catch (e) {
      if (e.name !== 'ConcurrentChangeError') throw e;
      changed = true;
      await reloadData();
    }
  }
  for (const bid of result.bookmarkIds) dropThumb(bid);
  if (result.folderIds.includes(state.selected)) state.selected = ALL;
  await afterMutation();
}

async function moveFolder(id, parentId) {
  if (!canMoveFolder(state.folders, id, parentId)) return;
  const folder = state.folders.find((f) => f.id === id);
  if ((folder?.parentId ?? null) === parentId) return;
  await state.db.moveFolder(id, parentId);
  if (parentId) state.expanded.add(parentId);
  saveExpanded();
  await afterMutation();
}

async function moveBookmark(id, folderId, expectedUrl) {
  const bm = state.bookmarks.get(id);
  if (!bm || bm.folderId === folderId) return;
  await state.db.updateBookmark(id, { folderId }, { expectedUrl });
  await afterMutation();
}

async function toggleFavorite(id, expectedUrl) {
  const bm = state.bookmarks.get(id);
  if (!bm) return;
  try {
    const updated = await state.db.updateBookmark(id, { favorite: !bm.favorite }, { expectedUrl });
    state.bookmarks.set(id, updated);
    if (state.favOnly) renderView();
    else grid.refresh(id);
    await notifyDataChanged();
  } catch (e) {
    setStatus(`お気に入りを変えられませんでした: ${e.message}`);
    await reloadData();
  }
}


$('tree').addEventListener('click', async (event) => {
  const row = event.target.closest('.node-row');
  if (!row) return;
  const id = row.dataset.id;
  const action = event.target.closest('[data-action]')?.dataset.action;
  try {
    if (action === 'toggle' && event.target.textContent) {
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      saveExpanded();
      renderTree();
    } else if (action === 'add') await createFolder(id);
    else if (action === 'rename') await renameFolder(id);
    else if (action === 'delete') await deleteFolder(id);
    else select(id);
  } catch (e) {
    setStatus(`操作できませんでした: ${e.message}`);
  }
});

$('tree').addEventListener('keydown', (event) => {
  const row = event.target.closest('.node-row');
  if (!row || event.target !== row) return;
  const id = row.dataset.id;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    select(id);
    $('tree').querySelector(`.node-row[data-id="${CSS.escape(id)}"]`)?.focus();
  } else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && row.hasAttribute('aria-expanded')) {
    event.preventDefault();
    if (event.key === 'ArrowRight') state.expanded.add(id);
    else state.expanded.delete(id);
    saveExpanded();
    renderTree();
    $('tree').querySelector(`.node-row[data-id="${CSS.escape(id)}"]`)?.focus();
  }
});

$('tree').addEventListener('dragstart', (event) => {
  const row = event.target.closest('.node-row[draggable="true"]');
  if (!row) return;
  dragging = { type: 'folder', id: row.dataset.id };
  event.dataTransfer.setData(DRAG_FOLDER, row.dataset.id);
  event.dataTransfer.effectAllowed = 'move';
});

function dropTargetId(row) {
  const id = row?.dataset.id;
  if (!id || id === ALL) return undefined;
  return id === ROOT ? null : id;
}

function canDrop(row) {
  if (!dragging) return false;
  const target = dropTargetId(row);
  if (target === undefined) return false;
  if (dragging.type === 'folder') return canMoveFolder(state.folders, dragging.id, target);
  return true;
}

$('tree').addEventListener('dragover', (event) => {
  const row = event.target.closest('.node-row');
  if (!canDrop(row)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  for (const el of $('tree').querySelectorAll('.drop-target')) if (el !== row) el.classList.remove('drop-target');
  row.classList.add('drop-target');
});

$('tree').addEventListener('dragleave', (event) => {
  const row = event.target.closest('.node-row');
  if (row && !row.contains(event.relatedTarget)) row.classList.remove('drop-target');
});

$('tree').addEventListener('drop', async (event) => {
  const row = event.target.closest('.node-row');
  row?.classList.remove('drop-target');
  if (!canDrop(row)) return;
  event.preventDefault();
  const target = dropTargetId(row);
  const current = dragging;
  dragging = null;
  try {
    if (current.type === 'folder') await moveFolder(current.id, target);
    else await moveBookmark(current.id, target, current.url);
  } catch (e) {
    setStatus(`移動できませんでした: ${e.message}`);
    await reloadData();
  }
});

document.addEventListener('dragend', () => {
  dragging = null;
  for (const el of document.querySelectorAll('.drop-target, .dragging')) el.classList.remove('drop-target', 'dragging');
});


$('grid').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const id = button.closest('.card')?.dataset.id;
  if (!id) return;
  // 再描画前の古いカードを押したときに、置き換わった別ページを変えないよう、カードに出ていた URL で照合する。
  const url = button.closest('.card').dataset.url;
  if (button.dataset.action === 'star') await toggleFavorite(id, url);
  else if (button.dataset.action === 'edit') openEdit(id);
  else await runLaterAction(button, id, url);
});

const LATER_DONE = {
  seen: () => '見たページを あとで見る から外しました',
  move: ({ status }) => (status === 'created' ? 'ブックマークに移しました' : '登録済みのページだったので、あとで見る から外しました'),
  dismiss: () => '×を付けて あとで見る から外しました',
};

async function runLaterAction(button, id, url) {
  const run = {
    seen: () => state.db.removeLater(id, { expectedUrl: url }),
    move: () => state.db.moveLaterToBookmark(id, { expectedUrl: url }),
    dismiss: () => sendMessage({ type: 'dismissLater', id, url }),
  }[button.dataset.action];
  if (!run) return;
  button.disabled = true;
  try {
    const result = await run();
    await afterMutation();
    setStatus(LATER_DONE[button.dataset.action](result));
  } catch (e) {
    button.disabled = false;
    setStatus(`できませんでした: ${e.message}`);
    await reloadData();
  }
}

$('grid').addEventListener('dragstart', (event) => {
  const card = event.target.closest('.card');
  if (!card) return;
  dragging = { type: 'bookmark', id: card.dataset.id, url: card.dataset.url };
  card.classList.add('dragging');
  event.dataTransfer.setData(DRAG_BOOKMARK, card.dataset.id);
  const bm = state.bookmarks.get(card.dataset.id);
  if (bm) event.dataTransfer.setData('text/uri-list', bm.url);
  event.dataTransfer.effectAllowed = 'move';
});


function renderTagFilter() {
  const counts = tagCounts(state.bookmarks);
  const box = $('tag-filter');
  box.replaceChildren(
    ...state.tags.map((tag) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tag-toggle';
      b.dataset.id = tag.id;
      b.setAttribute('aria-pressed', String(state.tagFilter.includes(tag.id)));
      const name = document.createElement('span');
      name.textContent = tag.name;
      const c = document.createElement('span');
      c.className = 'count';
      c.textContent = String(counts.get(tag.id) ?? 0);
      b.append(name, c);
      return b;
    }),
  );
  if (state.tags.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'タグはまだありません';
    box.append(p);
  }
  $('tag-filter-clear').hidden = state.tagFilter.length === 0;
}

$('tag-filter').addEventListener('click', (event) => {
  const id = event.target.closest('.tag-toggle')?.dataset.id;
  if (!id) return;
  state.tagFilter = state.tagFilter.includes(id) ? state.tagFilter.filter((t) => t !== id) : [...state.tagFilter, id];
  leaveLater();
  renderTagFilter();
  renderView({ resetScroll: true });
});

$('tag-filter-clear').addEventListener('click', () => {
  state.tagFilter = [];
  leaveLater();
  renderTagFilter();
  renderView({ resetScroll: true });
});


// 名前変更と統合は行の中で入力させる。別のダイアログを重ねると、どのタグを操作しているのかが見えなくなる。
const tagManager = { editing: null, merging: null };

function setTagMessage(text, isError = false) {
  $('tags-message').textContent = text;
  $('tags-message').classList.toggle('error', isError);
}

function renderTagManager() {
  const counts = tagCounts(state.bookmarks);
  const list = $('tag-manage-list');
  // 別の画面の変更で描き直しても、書きかけの新しい名前と選んでいた統合先は残す。
  const draftFor = (selector, id) => {
    const el = list.querySelector(selector);
    return el && el.closest('.tag-manage-row').dataset.id === id ? el.value : undefined;
  };
  const draftName = draftFor('.tag-rename-input', tagManager.editing);
  const draftTarget = draftFor('.tag-merge-target', tagManager.merging);
  const hadFocus = list.contains(document.activeElement);
  if (!state.tags.some((t) => t.id === tagManager.editing)) tagManager.editing = null;
  if (!state.tags.some((t) => t.id === tagManager.merging)) tagManager.merging = null;
  list.replaceChildren();
  if (state.tags.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'タグはまだありません';
    list.append(li);
    return;
  }
  for (const tag of state.tags) {
    const li = document.createElement('li');
    li.className = 'tag-manage-row';
    li.dataset.id = tag.id;
    const button = (action, text, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.action = action;
      b.textContent = text;
      if (cls) b.className = cls;
      return b;
    };
    if (tagManager.editing === tag.id) {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = draftName ?? tag.name;
      input.className = 'tag-rename-input';
      input.setAttribute('aria-label', `${tag.name} の新しい名前`);
      li.append(input, button('rename-save', '保存', 'primary'), button('cancel', 'キャンセル'));
      list.append(li);
      if (draftName === undefined || hadFocus) input.focus();
      if (draftName === undefined) input.select();
      continue;
    }
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = tag.name;
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = `${counts.get(tag.id) ?? 0} 件`;
    li.append(name, count);
    if (tagManager.merging === tag.id) {
      const select = document.createElement('select');
      select.className = 'tag-merge-target';
      select.setAttribute('aria-label', `${tag.name} の統合先`);
      for (const other of state.tags) if (other.id !== tag.id) select.append(new Option(other.name, other.id));
      if (draftTarget && [...select.options].some((o) => o.value === draftTarget)) select.value = draftTarget;
      li.append(select, button('merge-run', '統合する', 'primary'), button('cancel', 'キャンセル'));
    } else {
      li.append(button('rename', '名前を変える'));
      if (state.tags.length > 1) li.append(button('merge', '統合…'));
      li.append(button('delete', '削除', 'danger'));
    }
    list.append(li);
  }
}

// 確認に出した件数と実際に変える対象を揃える。確認の間に別の画面で付け外しされていたら、件数を出し直して確かめ直す。
async function confirmTagChange(tag, confirmAndRun) {
  let lead = '';
  for (;;) {
    const ids = [...state.bookmarks.values()].filter((b) => b.tagIds.includes(tag.id)).map((b) => b.id);
    try {
      return Boolean(await confirmAndRun(ids, ids.length, lead));
    } catch (e) {
      if (e.name !== 'ConcurrentChangeError') throw e;
      lead = '確認の後でこのタグの付いたブックマークが変わりました。件数を確かめ直してください。\n';
      await reloadData();
      if (!state.tags.some((t) => t.id === tag.id)) return false;
    }
  }
}

async function runTagAction(action, tag, row) {
  if (action === 'rename') tagManager.editing = tag.id;
  else if (action === 'merge') tagManager.merging = tag.id;
  else if (action === 'cancel') {
    tagManager.editing = null;
    tagManager.merging = null;
  } else if (action === 'rename-save') {
    const name = row.querySelector('.tag-rename-input').value;
    const renamed = await state.db.renameTag(tag.id, name);
    tagManager.editing = null;
    setTagMessage(`「${tag.name}」を「${renamed.name}」に変えました`);
    await afterMutation();
  } else if (action === 'merge-run') {
    const target = state.tags.find((t) => t.id === row.querySelector('.tag-merge-target').value);
    if (!target) return;
    const done = await confirmTagChange(tag, (ids, n, lead) =>
      confirmDialog('タグを統合', `${lead}「${tag.name}」（${n} 件）を「${target.name}」にまとめます。「${tag.name}」は消え、付いていたブックマークには「${target.name}」が付きます。`, '統合する')
        .then((ok) => ok && state.db.mergeTags(tag.id, target.id, { expectedBookmarkIds: ids })));
    if (!done) return;
    tagManager.merging = null;
    if (state.tagFilter.includes(tag.id)) state.tagFilter = [...new Set(state.tagFilter.map((id) => (id === tag.id ? target.id : id)))];
    setTagMessage(`「${tag.name}」を「${target.name}」に統合しました`);
    await afterMutation();
  } else if (action === 'delete') {
    const done = await confirmTagChange(tag, (ids, n, lead) => {
      const detail = n > 0 ? `付いている ${n} 件のブックマークから外れます（ブックマーク自体は消えません）。` : 'どのブックマークにも付いていません。';
      return confirmDialog('タグを削除', `${lead}タグ「${tag.name}」を削除します。${detail}`).then((ok) => ok && state.db.deleteTag(tag.id, { expectedBookmarkIds: ids }));
    });
    if (!done) return;
    setTagMessage(`「${tag.name}」を削除しました`);
    await afterMutation();
  }
  renderTagManager();
}

$('tag-manage-list').addEventListener('click', async (event) => {
  const action = event.target.closest('button[data-action]')?.dataset.action;
  const row = event.target.closest('.tag-manage-row');
  const tag = state.tags.find((t) => t.id === row?.dataset.id);
  if (!action || !tag) return;
  try {
    await runTagAction(action, tag, row);
  } catch (e) {
    setTagMessage(e.message, true);
    await reloadData();
  }
});

$('tag-manage-list').addEventListener('keydown', (event) => {
  if (!event.target.classList.contains('tag-rename-input') || event.isComposing) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    event.target.closest('.tag-manage-row').querySelector('[data-action="rename-save"]').click();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    tagManager.editing = null;
    renderTagManager();
  }
});

async function createTagFromInput() {
  try {
    const tag = await state.db.createTag($('new-tag-name').value);
    $('new-tag-name').value = '';
    setTagMessage(`「${tag.name}」を作りました`);
    await afterMutation();
  } catch (e) {
    setTagMessage(e.message, true);
  }
}

$('new-tag').addEventListener('click', createTagFromInput);
$('new-tag-name').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  createTagFromInput();
});

$('manage-tags').addEventListener('click', () => {
  tagManager.editing = null;
  tagManager.merging = null;
  setTagMessage('');
  renderTagManager();
  $('tags-dialog').showModal();
});


$('new-folder').addEventListener('click', () => {
  const parent = state.selected !== ALL && state.selected !== ROOT ? state.selected : null;
  createFolder(parent).catch((e) => setStatus(`作成できませんでした: ${e.message}`));
});

$('video-filter').addEventListener('click', () => {
  state.videoOnly = !state.videoOnly;
  leaveLater();
  $('video-filter').setAttribute('aria-pressed', String(state.videoOnly));
  renderView({ resetScroll: true });
});

$('later-filter').addEventListener('click', () => {
  state.laterView = !state.laterView;
  renderLaterToggle();
  renderTree();
  renderView({ resetScroll: true });
});

async function renderVideoDest(message = '') {
  const folder = await videoFolderState(state.db);
  $('setting-video-dest').textContent = folder.handle ? `フォルダ「${folder.name}」` : DEFAULT_VIDEO_DIR;
  $('setting-video-reset').hidden = !folder.handle;
  $('setting-video-message').textContent = message;
}

$('settings-open').addEventListener('click', () => renderVideoDest());
$('setting-video-choose').addEventListener('click', async () => {
  try {
    const handle = await chooseVideoFolder(state.db);
    await sendMessage({ type: 'resumeVideos' });
    await renderVideoDest(`これからの動画は「${handle.name}」に保存します。`);
  } catch (e) {
    // 選ぶダイアログを閉じただけのときは、今の保存先のままにする。
    await renderVideoDest(e.name === 'AbortError' ? '' : `フォルダを選べませんでした: ${e.message}`);
  }
  await reloadVideos();
});
$('setting-video-reset').addEventListener('click', async () => {
  await state.db.setVideoFolder(null);
  // 選んだフォルダの許可を待っていた保存は、ダウンロードフォルダへの保存として続ける。
  await sendMessage({ type: 'resumeVideos' });
  await renderVideoDest(`これからの動画は ${DEFAULT_VIDEO_DIR} に保存します。`);
  await reloadVideos();
});

$('fav-filter').addEventListener('click', () => {
  state.favOnly = !state.favOnly;
  leaveLater();
  $('fav-filter').setAttribute('aria-pressed', String(state.favOnly));
  renderView({ resetScroll: true });
});


const worker = new Worker(new URL('./search-worker.js', import.meta.url), { type: 'module' });
let searchSeq = 0;
const searchWaiters = new Map();
worker.onmessage = (event) => {
  const { requestId } = event.data;
  searchWaiters.get(requestId)?.(event.data);
  searchWaiters.delete(requestId);
};

function runSearch(query) {
  const requestId = ++searchSeq;
  return new Promise((resolve) => {
    searchWaiters.set(requestId, (data) => {
      // 入力が続いている間の古い結果で画面を書き換えない。
      if (requestId !== searchSeq || data.cancelled) return resolve(false);
      if (data.error) {
        setStatus(`検索できませんでした: ${data.error}`);
        return resolve(false);
      }
      state.searchIds = data.ids;
      state.lastSearchMs = data.elapsedMs;
      return resolve(true);
    });
    worker.postMessage({ requestId, query });
  });
}

let searchTimer = 0;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const query = $('search').value.trim();
    state.query = query;
    if (query) leaveLater();
    if (!query) {
      searchSeq++;
      state.searchIds = null;
      renderView({ resetScroll: true });
      return;
    }
    setStatus('検索中…');
    if (await runSearch(query)) {
      renderView({ resetScroll: true });
      document.body.dataset.searchMs = String(Math.round(state.lastSearchMs ?? 0));
    }
  }, 150);
});


chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'dataChanged') scheduleReload();
  else if (message?.type === 'videosChanged') reloadVideos().catch((e) => setStatus(e.message));
  else if (message?.type === 'video:progress') {
    const video = state.videoList.find((v) => v.id === message.id);
    if (!video) return;
    video.progress = message.progress;
    grid.refresh(video.bookmarkId);
    if ($('edit-dialog').open && editState.id === video.bookmarkId) applyProgress($('edit-videos'), message);
  }
});

let reloadTimer = 0;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => reloadData().catch((e) => setStatus(e.message)), 100);
}

async function boot() {
  state.db = await PagemarkDb.open();
  await reloadData();
  setupTransfer({ db: state.db, setStatus, confirmDialog, afterMutation });
  setupDismissed({ setStatus });
  const editId = new URLSearchParams(location.hash.slice(1)).get('edit');
  if (editId && state.bookmarks.has(editId)) {
    const bm = state.bookmarks.get(editId);
    if (bm.folderId) expandTo(bm.folderId);
    openEdit(editId);
  }
  document.body.dataset.ready = 'true';
}

boot().catch((e) => setStatus(`読み込めませんでした: ${e.message}`));

window.pagemarkList = { state, grid, linkQueue, reloadData };
