import { openDB } from '../vendor/idb.js';
import { normalizeUrl, hostnameOf } from './url.js';
import { documentGrams } from './search-index.js';
import { descendantIds, canMoveFolder } from './folder-tree.js';
import { cleanTagName, tagKey, uniqueTagNames } from './tags.js';
import { canTransition, isActive } from './video-status.js';

export const DB_NAME = 'pagemark';
const DB_VERSION = 4;

const BOOKMARK_STORES = ['bookmarks', 'thumbs', 'texts', 'grams', 'links'];
const ALL_STORES = ['folders', 'tags', ...BOOKMARK_STORES];
// 「あとで見る」はブックマークの thumbs と分けて持つ。同じ store に入れると、ブックマークだけを置き換える読み込み
// （あとで見るを持たない古いファイル）の clear で、残すはずのあとで見るの画像まで消える。
const LATER_STORES = ['later', 'laterThumbs'];
// 動画の記録は置き換えの読み込みでも消さない（ファイルはディスクに残っているため）。表示するときに
// ブックマークの ID と URL の両方で照合するので、読み込みで同じ ID に別ページが入っても取り違えない。
const DELETE_STORES = [...BOOKMARK_STORES, 'videos'];
const VIDEO_FOLDER_KEY = 'videoFolder';
// フォルダの許可（FileSystemDirectoryHandle）は書き出せないので、復元したときは名前だけを残して選び直してもらう。
const VIDEO_FOLDER_HINT_KEY = 'videoFolderToChoose';

export class DuplicateBookmarkError extends Error {
  constructor(existing) {
    super('このページはすでに登録されています');
    this.name = 'DuplicateBookmarkError';
    this.existing = existing;
  }
}

export class ConcurrentChangeError extends Error {
  constructor(message = '書き出し中にデータが変わりました。もう一度書き出してください') {
    super(message);
    this.name = 'ConcurrentChangeError';
  }
}

export class NotFoundError extends Error {
  constructor(what) {
    super(`${what} が見つかりません`);
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

async function upgrade(db, oldVersion, _newVersion, tx) {
  if (oldVersion < 1) {
    const folders = db.createObjectStore('folders', { keyPath: 'id' });
    folders.createIndex('parentId', 'parentId');
    const bookmarks = db.createObjectStore('bookmarks', { keyPath: 'id' });
    bookmarks.createIndex('key', 'key', { unique: true });
    bookmarks.createIndex('folderId', 'folderId');
    bookmarks.createIndex('createdAt', 'createdAt');
    db.createObjectStore('thumbs', { keyPath: 'id' });
    db.createObjectStore('texts', { keyPath: 'id' });
    const grams = db.createObjectStore('grams', { keyPath: 'id' });
    grams.createIndex('gram', 'grams', { multiEntry: true });
    db.createObjectStore('links', { keyPath: 'id' });
  }
  if (oldVersion < 2) {
    const tags = db.createObjectStore('tags', { keyPath: 'id' });
    tags.createIndex('key', 'key', { unique: true });
    const bookmarks = tx.objectStore('bookmarks');
    bookmarks.createIndex('tagIds', 'tagIds', { multiEntry: true });
    // 版 1 の項目に tagIds が無いままだと、読む側のすべてで欠けている場合を考えなければならない。
    for (let cursor = await bookmarks.openCursor(); cursor; cursor = await cursor.continue()) {
      if (!Array.isArray(cursor.value.tagIds)) await cursor.update({ ...cursor.value, tagIds: [] });
    }
  }
  if (oldVersion < 3) {
    const videos = db.createObjectStore('videos', { keyPath: 'id' });
    videos.createIndex('bookmarkId', 'bookmarkId');
    videos.createIndex('downloadId', 'downloadId');
    // FileSystemDirectoryHandle は chrome.storage に入らないので、IndexedDB に置く。
    db.createObjectStore('handles');
  }
  if (oldVersion < 4) {
    const later = db.createObjectStore('later', { keyPath: 'id' });
    later.createIndex('key', 'key', { unique: true });
    db.createObjectStore('laterThumbs', { keyPath: 'id' });
  }
}

function abort(tx) {
  tx.done.catch(() => {});
  tx.abort();
}

function newId() {
  return crypto.randomUUID();
}

function requireTagName(name) {
  const cleaned = cleanTagName(name);
  if (!cleaned) throw new ValidationError('タグ名を入力してください');
  return cleaned;
}

// 名前で受け取ったタグを ID に直す。無い名前は同じトランザクションで作るので、途中で失敗しても使われないタグは残らない。
async function resolveTagIds(tx, names) {
  const store = tx.objectStore('tags');
  const ids = [];
  for (const name of uniqueTagNames(names)) {
    const key = tagKey(name);
    let tag = await store.index('key').get(key);
    if (!tag) {
      tag = { id: newId(), name, key, createdAt: Date.now() };
      await store.put(tag);
    }
    if (!ids.includes(tag.id)) ids.push(tag.id);
  }
  return ids;
}

// 確認ダイアログを出している間に別の画面で同じタグが付けられると、確認していないブックマークまで変えてしまうため、
// 確認に出した対象（タグが付いていたブックマークの ID）を渡されたら、変更するトランザクションの中で同じかを照合する。
function assertSameTagged(tagged, expectedBookmarkIds) {
  if (!expectedBookmarkIds) return;
  const now = tagged.map((b) => b.id).sort().join('\n');
  if (now !== [...expectedBookmarkIds].sort().join('\n')) {
    throw new ConcurrentChangeError('確認の後でこのタグの付いたブックマークが変わりました。件数を確かめ直してください');
  }
}

function cleanName(name) {
  const trimmed = String(name ?? '').trim();
  if (trimmed === '') throw new ValidationError('フォルダ名を入力してください');
  return trimmed;
}

export function buildBookmarkRecord(input, { now = Date.now(), thumbKind = null } = {}) {
  const key = normalizeUrl(input.url);
  if (!key) throw new ValidationError('http(s) のページだけ登録できます');
  // 書き出しファイルなど手書きの URL をそのまま持つと、リンクの href（ブラウザが整えた形）と食い違う。
  const url = new URL(input.url).href;
  const title = String(input.title ?? '').trim() || url;
  return {
    id: input.id ?? newId(),
    url,
    key,
    title,
    siteName: String(input.siteName ?? '').trim() || hostnameOf(url),
    folderId: input.folderId ?? null,
    favorite: Boolean(input.favorite),
    tagIds: [],
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
    thumbKind,
  };
}

export function buildLaterRecord(input, { now = Date.now(), thumbKind = null } = {}) {
  const key = normalizeUrl(input.url);
  if (!key) throw new ValidationError('http(s) のページだけ追加できます');
  const url = new URL(input.url).href;
  return {
    id: input.id ?? newId(),
    url,
    key,
    title: String(input.title ?? '').trim() || url,
    siteName: String(input.siteName ?? '').trim() || hostnameOf(url),
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
    thumbKind,
    needsThumb: Boolean(input.needsThumb) && !thumbKind,
  };
}

async function putLaterRows(tx, record, thumb) {
  await tx.objectStore('later').put(record);
  if (thumb) await tx.objectStore('laterThumbs').put({ ...thumb, id: record.id });
}

async function putBookmarkRows(tx, record, { text = '', thumb = null, link = null }) {
  await tx.objectStore('bookmarks').put(record);
  await tx.objectStore('texts').put({ id: record.id, text });
  await tx.objectStore('grams').put({ id: record.id, grams: documentGrams({ ...record, text }) });
  if (thumb) await tx.objectStore('thumbs').put({ ...thumb, id: record.id });
  if (link) await tx.objectStore('links').put({ ...link, id: record.id });
}

export class VideoBusyError extends Error {
  constructor() {
    super('動画を保存している途中のブックマークがあります。保存を中止するか終わるのを待ってから削除してください');
    this.name = 'VideoBusyError';
  }
}

// 保存の途中の記録を消すと、書き込みが続いているファイルを画面から中止も追跡もできなくなる。
async function assertNoActiveVideos(tx, bookmarkIds) {
  const byBookmark = tx.objectStore('videos').index('bookmarkId');
  for (const id of bookmarkIds) {
    if ((await byBookmark.getAll(id)).some(isActive)) throw new VideoBusyError();
  }
}

// 保存した動画のファイルは消さず、記録だけを外す。
async function deleteBookmarkRows(tx, id) {
  for (const store of BOOKMARK_STORES) await tx.objectStore(store).delete(id);
  const videos = tx.objectStore('videos');
  for (const vid of await videos.index('bookmarkId').getAllKeys(id)) await videos.delete(vid);
}

export class PagemarkDb {
  constructor(idb) {
    this.idb = idb;
  }

  static async open(name = DB_NAME, { onTerminated } = {}) {
    const idb = await openDB(name, DB_VERSION, { upgrade, terminated: onTerminated });
    return new PagemarkDb(idb);
  }

  close() {
    this.idb.close();
  }


  listFolders() {
    return this.idb.getAll('folders');
  }

  async createFolder({ name, parentId = null }) {
    const tx = this.idb.transaction('folders', 'readwrite');
    if (parentId !== null && !(await tx.store.get(parentId))) {
      abort(tx);
      throw new NotFoundError('親フォルダ');
    }
    const folder = { id: newId(), name: cleanName(name), parentId, createdAt: Date.now() };
    await tx.store.put(folder);
    await tx.done;
    return folder;
  }

  async renameFolder(id, name) {
    const tx = this.idb.transaction('folders', 'readwrite');
    const folder = await tx.store.get(id);
    if (!folder) {
      abort(tx);
      throw new NotFoundError('フォルダ');
    }
    folder.name = cleanName(name);
    await tx.store.put(folder);
    await tx.done;
    return folder;
  }

  async moveFolder(id, parentId) {
    const tx = this.idb.transaction('folders', 'readwrite');
    const folders = await tx.store.getAll();
    const folder = folders.find((f) => f.id === id);
    if (!folder) {
      abort(tx);
      throw new NotFoundError('フォルダ');
    }
    if (!canMoveFolder(folders, id, parentId)) {
      abort(tx);
      throw new ValidationError('フォルダを自分自身や配下のフォルダには移動できません');
    }
    folder.parentId = parentId;
    await tx.store.put(folder);
    await tx.done;
    return folder;
  }

  async folderStats(id) {
    const tx = this.idb.transaction(['folders', 'bookmarks']);
    const folders = await tx.objectStore('folders').getAll();
    if (!folders.some((f) => f.id === id)) throw new NotFoundError('フォルダ');
    const ids = descendantIds(folders, id);
    const bookmarkIds = [];
    const bookmarkKeys = [];
    const byFolder = tx.objectStore('bookmarks').index('folderId');
    for (const fid of ids) {
      for (const b of await byFolder.getAll(fid)) {
        bookmarkIds.push(b.id);
        bookmarkKeys.push(`${b.id}\t${b.url}`);
      }
    }
    await tx.done;
    return {
      folderCount: ids.length,
      subfolderCount: ids.length - 1,
      bookmarkCount: bookmarkIds.length,
      folderIds: ids,
      bookmarkIds,
      bookmarkKeys,
    };
  }

  // 確認ダイアログを出している間に別タブで中身が増えると、確認していないブックマークまで消してしまうため、
  // expected（folderStats の結果）を渡されたら削除トランザクションの中で対象が同じかを照合する。
  async deleteFolder(id, expected = null) {
    const tx = this.idb.transaction([...ALL_STORES, 'videos'], 'readwrite');
    const folders = await tx.objectStore('folders').getAll();
    if (!folders.some((f) => f.id === id)) {
      abort(tx);
      throw new NotFoundError('フォルダ');
    }
    const ids = descendantIds(folders, id);
    const byFolder = tx.objectStore('bookmarks').index('folderId');
    if (expected) {
      // ID だけで比べると、置き換え読み込みで同じ ID に入った別ページを確認なしに消してしまう。
      const current = [];
      for (const fid of ids) for (const b of await byFolder.getAll(fid)) current.push(`${b.id}\t${b.url}`);
      const same = (a, b) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
      if (!same(ids, expected.folderIds) || !same(current, expected.bookmarkKeys)) {
        abort(tx);
        throw new ConcurrentChangeError('確認の後でフォルダの中身が変わりました。件数を確かめ直してください');
      }
    }
    try {
      const inside = [];
      for (const fid of ids) inside.push(...(await byFolder.getAllKeys(fid)));
      await assertNoActiveVideos(tx, inside);
    } catch (e) {
      abort(tx);
      throw e;
    }
    const deletedBookmarkIds = [];
    for (const fid of ids) {
      for (const bid of await byFolder.getAllKeys(fid)) {
        await deleteBookmarkRows(tx, bid);
        deletedBookmarkIds.push(bid);
      }
      await tx.objectStore('folders').delete(fid);
    }
    await tx.done;
    return { folderIds: ids, bookmarkIds: deletedBookmarkIds };
  }


  listBookmarks() {
    return this.idb.getAll('bookmarks');
  }

  getBookmark(id) {
    return this.idb.get('bookmarks', id);
  }

  async findBookmarkByUrl(url) {
    const key = normalizeUrl(url);
    if (!key) return null;
    return (await this.idb.getFromIndex('bookmarks', 'key', key)) ?? null;
  }

  async addBookmark(input, { text = '', thumb = null } = {}) {
    const record = buildBookmarkRecord(input, { thumbKind: thumb?.kind ?? null });
    const tx = this.idb.transaction(ALL_STORES, 'readwrite');
    const existing = await tx.objectStore('bookmarks').index('key').get(record.key);
    if (existing) {
      abort(tx);
      throw new DuplicateBookmarkError(existing);
    }
    if (record.folderId !== null && !(await tx.objectStore('folders').get(record.folderId))) {
      abort(tx);
      throw new NotFoundError('フォルダ');
    }
    record.tagIds = await resolveTagIds(tx, input.tags ?? []);
    await putBookmarkRows(tx, record, { text, thumb });
    await tx.done;
    return record;
  }

  // 画面を開いている間に別タブの置き換え読み込みで同じ ID に別ページが入ることがあるため、
  // expectedUrl を渡されたら表示していたページと同じときだけ変更する。
  async updateBookmark(id, patch, { expectedUrl = null } = {}) {
    const tx = this.idb.transaction(['folders', 'tags', 'bookmarks', 'texts', 'grams'], 'readwrite');
    const bookmarks = tx.objectStore('bookmarks');
    const record = await bookmarks.get(id);
    if (!record) {
      abort(tx);
      throw new NotFoundError('ブックマーク');
    }
    if (expectedUrl !== null && record.url !== expectedUrl) {
      abort(tx);
      throw new ConcurrentChangeError('別の画面でこのブックマークが置き換えられました。表示を更新してください');
    }
    const next = { ...record };
    if ('title' in patch) next.title = String(patch.title ?? '').trim() || record.url;
    if ('favorite' in patch) next.favorite = Boolean(patch.favorite);
    if ('folderId' in patch) {
      const folderId = patch.folderId ?? null;
      if (folderId !== null && !(await tx.objectStore('folders').get(folderId))) {
        abort(tx);
        throw new NotFoundError('フォルダ');
      }
      next.folderId = folderId;
    }
    // tags は { add: 名前[], remove: ID[] } の差分で受け取り、今の記録に当てる（呼び出し元が見ていた一式で上書きしない）。
    if (patch.tags) {
      const kept = record.tagIds.filter((id) => !(patch.tags.remove ?? []).includes(id));
      const added = await resolveTagIds(tx, patch.tags.add ?? []);
      next.tagIds = [...new Set([...kept, ...added])];
    }
    next.updatedAt = Date.now();
    await bookmarks.put(next);
    if (next.title !== record.title) {
      const text = (await tx.objectStore('texts').get(id))?.text ?? '';
      await tx.objectStore('grams').put({ id, grams: documentGrams({ ...next, text }) });
    }
    await tx.done;
    return next;
  }

  async deleteBookmark(id, { expectedUrl = null } = {}) {
    const tx = this.idb.transaction(DELETE_STORES, 'readwrite');
    if (expectedUrl !== null && (await tx.objectStore('bookmarks').get(id))?.url !== expectedUrl) {
      abort(tx);
      throw new ConcurrentChangeError('別の画面でこのブックマークが置き換えられました。表示を更新してください');
    }
    try {
      await assertNoActiveVideos(tx, [id]);
    } catch (e) {
      abort(tx);
      throw e;
    }
    await deleteBookmarkRows(tx, id);
    await tx.done;
  }

  async listLater() {
    return (await this.idb.getAll('later')).sort((a, b) => b.createdAt - a.createdAt);
  }

  getLater(id) {
    return this.idb.get('later', id);
  }

  async findLaterByUrl(url) {
    const key = normalizeUrl(url);
    if (!key) return null;
    return (await this.idb.getFromIndex('later', 'key', key)) ?? null;
  }

  async getLaterThumb(id) {
    return (await this.idb.get('laterThumbs', id)) ?? null;
  }

  // 同じページを 2 度足しても 1 件のまま、先に足したものを返す（右クリックとショートカットを続けて押しても増えない）。
  async addLater(input, { thumb = null } = {}) {
    const record = buildLaterRecord(input, { thumbKind: thumb?.kind ?? null });
    const tx = this.idb.transaction(LATER_STORES, 'readwrite');
    const existing = await tx.objectStore('later').index('key').get(record.key);
    if (existing) {
      abort(tx);
      return { status: 'exists', item: existing };
    }
    await putLaterRows(tx, record, thumb);
    await tx.done;
    return { status: 'created', item: record };
  }

  // 開く前に追加した項目の画像とタイトルを、ページを開いたときに一度だけ埋める。取りに行っている間に外された・
  // 別の画面で埋められた・置き換えの読み込みで同じ ID に別ページが入った項目は書き換えない。
  async fillLater(id, expectedUrl, { thumb = null, title = '', siteName = '' }) {
    const tx = this.idb.transaction(LATER_STORES, 'readwrite');
    const current = await tx.objectStore('later').get(id);
    if (!current || current.url !== expectedUrl || !current.needsThumb) {
      abort(tx);
      return null;
    }
    const next = {
      ...current,
      title: String(title ?? '').trim() || current.title,
      siteName: String(siteName ?? '').trim() || current.siteName,
      thumbKind: thumb?.kind ?? null,
      needsThumb: false,
      updatedAt: Date.now(),
    };
    await putLaterRows(tx, next, thumb);
    await tx.done;
    return next;
  }

  async removeLater(id, { expectedUrl = null } = {}) {
    const tx = this.idb.transaction(LATER_STORES, 'readwrite');
    const current = await tx.objectStore('later').get(id);
    if (!current) {
      abort(tx);
      return false;
    }
    if (expectedUrl !== null && current.url !== expectedUrl) {
      abort(tx);
      throw new ConcurrentChangeError('別の画面でこの項目が置き換えられました。表示を更新してください');
    }
    for (const store of LATER_STORES) await tx.objectStore(store).delete(id);
    await tx.done;
    return true;
  }

  // 作るブックマークと外す項目を同じトランザクションで扱い、途中で失敗してもどちらか一方だけが残らないようにする。
  // すでに登録済みのページなら、登録済みのほうを残してあとで見るからだけ外す。
  async moveLaterToBookmark(id, { expectedUrl = null } = {}) {
    const tx = this.idb.transaction([...ALL_STORES, ...LATER_STORES], 'readwrite');
    const item = await tx.objectStore('later').get(id);
    if (!item || (expectedUrl !== null && item.url !== expectedUrl)) {
      abort(tx);
      throw new ConcurrentChangeError('別の画面でこの項目が変わりました。表示を更新してください');
    }
    let bookmark = await tx.objectStore('bookmarks').index('key').get(item.key);
    const status = bookmark ? 'exists' : 'created';
    if (!bookmark) {
      const thumb = await tx.objectStore('laterThumbs').get(id);
      bookmark = buildBookmarkRecord({ url: item.url, title: item.title, siteName: item.siteName }, { thumbKind: thumb ? item.thumbKind : null });
      const { id: _laterId, ...thumbRow } = thumb ?? {};
      await putBookmarkRows(tx, bookmark, { thumb: thumb ? thumbRow : null });
    }
    for (const store of LATER_STORES) await tx.objectStore(store).delete(id);
    await tx.done;
    return { status, bookmark };
  }

  listTags() {
    return this.idb.getAll('tags');
  }

  async createTag(name) {
    const tx = this.idb.transaction('tags', 'readwrite');
    const cleaned = requireTagName(name);
    if (await tx.store.index('key').get(tagKey(cleaned))) {
      abort(tx);
      throw new ValidationError(`「${cleaned}」というタグはすでにあります`);
    }
    const tag = { id: newId(), name: cleaned, key: tagKey(cleaned), createdAt: Date.now() };
    await tx.store.put(tag);
    await tx.done;
    return tag;
  }

  // ブックマークはタグを ID で持つので、名前を変えるのはタグ 1 件の書き換えで済み、付いている項目すべてに反映される。
  async renameTag(id, name) {
    const tx = this.idb.transaction('tags', 'readwrite');
    const tag = await tx.store.get(id);
    if (!tag) {
      abort(tx);
      throw new NotFoundError('タグ');
    }
    const cleaned = requireTagName(name);
    const other = await tx.store.index('key').get(tagKey(cleaned));
    if (other && other.id !== id) {
      abort(tx);
      throw new ValidationError(`「${other.name}」というタグがすでにあります。まとめるときは統合を使ってください`);
    }
    const next = { ...tag, name: cleaned, key: tagKey(cleaned) };
    await tx.store.put(next);
    await tx.done;
    return next;
  }

  // 付いているブックマークから外すのと同じトランザクションで消さないと、存在しないタグを指す項目が残る。
  async deleteTag(id, { expectedBookmarkIds = null } = {}) {
    const tx = this.idb.transaction(['tags', 'bookmarks'], 'readwrite');
    if (!(await tx.objectStore('tags').get(id))) {
      abort(tx);
      throw new NotFoundError('タグ');
    }
    const bookmarks = tx.objectStore('bookmarks');
    const tagged = await bookmarks.index('tagIds').getAll(id);
    try {
      assertSameTagged(tagged, expectedBookmarkIds);
    } catch (e) {
      abort(tx);
      throw e;
    }
    const now = Date.now();
    for (const b of tagged) await bookmarks.put({ ...b, tagIds: b.tagIds.filter((t) => t !== id), updatedAt: now });
    await tx.objectStore('tags').delete(id);
    await tx.done;
    return { bookmarkCount: tagged.length };
  }

  async mergeTags(sourceId, targetId, { expectedBookmarkIds = null } = {}) {
    if (sourceId === targetId) throw new ValidationError('同じタグには統合できません');
    const tx = this.idb.transaction(['tags', 'bookmarks'], 'readwrite');
    const tags = tx.objectStore('tags');
    const [source, target] = await Promise.all([tags.get(sourceId), tags.get(targetId)]);
    if (!source || !target) {
      abort(tx);
      throw new NotFoundError('タグ');
    }
    const bookmarks = tx.objectStore('bookmarks');
    const tagged = await bookmarks.index('tagIds').getAll(sourceId);
    try {
      assertSameTagged(tagged, expectedBookmarkIds);
    } catch (e) {
      abort(tx);
      throw e;
    }
    const now = Date.now();
    for (const b of tagged) {
      const tagIds = b.tagIds.includes(targetId) ? b.tagIds.filter((t) => t !== sourceId) : b.tagIds.map((t) => (t === sourceId ? targetId : t));
      await bookmarks.put({ ...b, tagIds, updatedAt: now });
    }
    await tags.delete(sourceId);
    await tx.done;
    return { bookmarkCount: tagged.length, target };
  }

  async getThumb(id) {
    return (await this.idb.get('thumbs', id)) ?? null;
  }

  async getText(id) {
    return (await this.idb.get('texts', id))?.text ?? '';
  }


  // 確認中に置き換え読み込みで同じ ID へ別ページが入ることがあるため、確かめた URL と今の URL が同じときだけ保存する。
  async putLinkCheck(id, result, checkedUrl = null) {
    const tx = this.idb.transaction(['bookmarks', 'links'], 'readwrite');
    const record = await tx.objectStore('bookmarks').get(id);
    if (!record || (checkedUrl !== null && record.url !== checkedUrl)) {
      abort(tx);
      return null;
    }
    const row = { ...result, id };
    await tx.objectStore('links').put(row);
    await tx.done;
    return row;
  }

  async getLinkCheck(id) {
    return (await this.idb.get('links', id)) ?? null;
  }

  listLinkChecks() {
    return this.idb.getAll('links');
  }


  listVideos() {
    return this.idb.getAll('videos');
  }

  getVideo(id) {
    return this.idb.get('videos', id);
  }

  async listVideosOfBookmark(bookmarkId) {
    const [bookmark, videos] = await Promise.all([this.getBookmark(bookmarkId), this.idb.getAllFromIndex('videos', 'bookmarkId', bookmarkId)]);
    return videos.filter((v) => v.pageKey === bookmark?.key).sort((a, b) => b.createdAt - a.createdAt);
  }

  async findVideoByDownloadId(downloadId) {
    return (await this.idb.getFromIndex('videos', 'downloadId', downloadId)) ?? null;
  }

  // 同じページの同じ動画を、保存し終わる前にもう一度頼まれても二重には保存しない。
  async addVideo(input) {
    const tx = this.idb.transaction(['bookmarks', 'videos'], 'readwrite');
    const bookmark = await tx.objectStore('bookmarks').get(input.bookmarkId);
    if (!bookmark) {
      abort(tx);
      throw new NotFoundError('ブックマーク');
    }
    const same = await tx.objectStore('videos').index('bookmarkId').getAll(input.bookmarkId);
    if (same.some((v) => v.sourceUrl === input.sourceUrl && isActive(v))) {
      abort(tx);
      throw new ValidationError('この動画はすでに保存の途中です');
    }
    const now = Date.now();
    const video = {
      id: newId(),
      bookmarkId: bookmark.id,
      pageKey: bookmark.key,
      pageUrl: input.pageUrl ?? bookmark.url,
      sourceUrl: input.sourceUrl,
      kind: input.kind,
      filename: input.filename,
      headers: input.headers ?? {},
      status: 'queued',
      progress: 0,
      bytes: input.bytes ?? null,
      duration: input.duration ?? null,
      width: input.width ?? null,
      height: input.height ?? null,
      dest: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    await tx.objectStore('videos').put(video);
    await tx.done;
    return video;
  }

  // 状態を変える patch は、今の状態から移れる先のときだけ当てる。進み具合だけの patch は保存中のときだけ当てる。
  // 当てなかったとき（記録が消えた・すでに別の状態に移った）は null を返す。
  async updateVideo(id, patch) {
    const tx = this.idb.transaction('videos', 'readwrite');
    const current = await tx.store.get(id);
    const allowed =
      current &&
      ('status' in patch ? patch.status === current.status || canTransition(current.status, patch.status) : current.status === 'running');
    if (!allowed) {
      abort(tx);
      return null;
    }
    const next = { ...current, ...patch, updatedAt: Date.now() };
    await tx.store.put(next);
    await tx.done;
    return next;
  }

  // 保存の途中の記録を外すと、書き込み中のファイルがどの記録にも結び付かなくなるので、終わったものだけを外す。
  async deleteVideo(id) {
    const tx = this.idb.transaction('videos', 'readwrite');
    const current = await tx.store.get(id);
    if (!current) {
      abort(tx);
      throw new NotFoundError('動画の記録');
    }
    if (isActive(current)) {
      abort(tx);
      throw new ValidationError('保存の途中です。中止してから外してください');
    }
    await tx.store.delete(id);
    await tx.done;
  }

  async getVideoFolder() {
    return (await this.idb.get('handles', VIDEO_FOLDER_KEY)) ?? null;
  }

  async setVideoFolder(handle) {
    const tx = this.idb.transaction('handles', 'readwrite');
    if (handle) await tx.store.put(handle, VIDEO_FOLDER_KEY);
    else await tx.store.delete(VIDEO_FOLDER_KEY);
    await tx.store.delete(VIDEO_FOLDER_HINT_KEY);
    await tx.done;
  }

  // 別の画面で先にフォルダを選んでいても、その選択は消さない。
  async dismissVideoFolderHint() {
    await this.idb.delete('handles', VIDEO_FOLDER_HINT_KEY);
  }

  async getVideoFolderHint() {
    return (await this.idb.get('handles', VIDEO_FOLDER_HINT_KEY)) ?? null;
  }

  // 件数が多くてもチャンクに分けないのは、replace の途中で失敗したときに元のデータを失わないため。
  // entries の tags は名前で受け取り、同じ名前の既存タグがあればそれを使う（追加の読み込みでタグが二重にならない）。
  // 動画の記録は、この端末で保存した同じ ID の記録が手元にあれば手元を残す（保存の途中の記録を、ファイルの古い状態で上書きしない）。
  // later が null（あとで見るを持たない前のファイル）のときは、置き換えでも手元のあとで見るに触れない。
  async importRecords({ folders, tags = [], entries, videoFolder = null, later = null }, mode) {
    for (const f of folders) {
      if (typeof f?.id !== 'string' || typeof f.name !== 'string') throw new ValidationError('フォルダのデータが壊れています');
    }
    for (const e of entries) {
      const r = e?.record;
      if (typeof r?.id !== 'string' || typeof r.key !== 'string' || typeof r.url !== 'string') {
        throw new ValidationError('ブックマークのデータが壊れています');
      }
    }
    for (const e of later ?? []) {
      const r = e?.record;
      if (typeof r?.id !== 'string' || typeof r.key !== 'string' || typeof r.url !== 'string') {
        throw new ValidationError('あとで見るのデータが壊れています');
      }
    }
    const tx = this.idb.transaction([...ALL_STORES, ...LATER_STORES, 'videos', 'handles'], 'readwrite');
    try {
      if (mode === 'replace') {
        for (const store of ALL_STORES) await tx.objectStore(store).clear();
        if (later) for (const store of LATER_STORES) await tx.objectStore(store).clear();
      }
      const laterKeys = tx.objectStore('later').index('key');
      let laterAdded = 0;
      for (const { record, thumb } of later ?? []) {
        if (await laterKeys.get(record.key)) continue;
        await putLaterRows(tx, record, thumb);
        laterAdded += 1;
      }
      // 追加では、既存フォルダの有無を同じトランザクションで確かめないと、直前に別タブで消されたフォルダを
      // 参照するだけの項目が残り、ツリーからたどれなくなる。
      for (const folder of folders) {
        if (mode === 'add' && (await tx.objectStore('folders').get(folder.id))) continue;
        await tx.objectStore('folders').put(folder);
      }
      const tagStore = tx.objectStore('tags');
      for (const t of tags) {
        const name = requireTagName(t.name);
        if (await tagStore.index('key').get(tagKey(name))) continue;
        await tagStore.put({ id: newId(), name, key: tagKey(name), createdAt: Number.isFinite(t.createdAt) ? t.createdAt : Date.now() });
      }
      const keyIndex = tx.objectStore('bookmarks').index('key');
      const videoStore = tx.objectStore('videos');
      let added = 0;
      let videos = 0;
      const skipped = [];
      for (const entry of entries) {
        // 登録済みのページでも、そのページで保存した動画の記録は結び付け直す。
        let owner = await keyIndex.get(entry.record.key);
        if (owner) {
          skipped.push(entry.record.url);
        } else {
          owner = { ...entry.record, tagIds: await resolveTagIds(tx, entry.tags ?? []) };
          await putBookmarkRows(tx, owner, entry);
          added += 1;
        }
        for (const video of entry.videos ?? []) {
          const mine = await videoStore.get(video.id);
          // 前に読み込んだだけの記録はこの端末で保存したものではないので、ファイルの新しい状態で置き換える。
          if (!mine || (mine.restored && mode === 'replace')) {
            await videoStore.put({ ...video, bookmarkId: owner.id, pageKey: owner.key });
            videos += 1;
          } else if (mine.pageKey === owner.key && mine.bookmarkId !== owner.id) {
            // 置き換えでブックマークの ID が変わっても、同じページの手元の記録は見失わないよう結び付け直す。
            await videoStore.put({ ...mine, bookmarkId: owner.id });
          }
        }
      }
      const handles = tx.objectStore('handles');
      if (mode === 'replace' && !(await handles.get(VIDEO_FOLDER_KEY))) {
        if (videoFolder) await handles.put({ name: videoFolder.name }, VIDEO_FOLDER_HINT_KEY);
        else await handles.delete(VIDEO_FOLDER_HINT_KEY);
      }
      await tx.done;
      return { added, skipped, videos, later: laterAdded };
    } catch (e) {
      // put が同期的に投げた例外ではトランザクションが自動で中止されず、先に済んだ clear が確定してしまう。
      try {
        abort(tx);
      } catch {
        // 中止済みのトランザクションへの abort が投げる例外で、元の失敗理由を隠さない。
      }
      throw e;
    }
  }

  // フォルダとブックマークを別々に読むと、その間の移動で書き出しが存在しないフォルダを指しうるため、同じ読み取りで揃える。
  async snapshotIndex() {
    const tx = this.idb.transaction(['folders', 'tags', 'bookmarks']);
    const [folders, tags, bookmarks] = await Promise.all([
      tx.objectStore('folders').getAll(),
      tx.objectStore('tags').getAll(),
      tx.objectStore('bookmarks').getAll(),
    ]);
    await tx.done;
    return { folders, tags, bookmarks };
  }

  // 数千件のサムネイルを 1 度に読むとメモリを圧迫するため 1 件ずつ読み、その間に変わった項目があれば
  // 別ページの本文や画像が混ざった書き出しになるので中止する。
  async *iterateBookmarkEntries(records) {
    for (const record of records) {
      const tx = this.idb.transaction(['bookmarks', 'texts', 'thumbs', 'links', 'videos']);
      const [current, text, thumb, link, videos] = await Promise.all([
        tx.objectStore('bookmarks').get(record.id),
        tx.objectStore('texts').get(record.id),
        tx.objectStore('thumbs').get(record.id),
        tx.objectStore('links').get(record.id),
        tx.objectStore('videos').index('bookmarkId').getAll(record.id),
      ]);
      await tx.done;
      if (!current || JSON.stringify(current) !== JSON.stringify(record)) {
        throw new ConcurrentChangeError();
      }
      yield { record, text: text?.text ?? '', thumb: thumb ?? null, link: link ?? null, videos: videos.filter((v) => v.pageKey === record.key) };
    }
  }

  // 書き出しの途中で外された項目は、外した後の状態として書き出しに含めない。画像は項目と同じ読み取りで揃える。
  async *iterateLaterEntries() {
    for (const { id } of await this.listLater()) {
      const tx = this.idb.transaction(LATER_STORES);
      const [record, thumb] = await Promise.all([tx.objectStore('later').get(id), tx.objectStore('laterThumbs').get(id)]);
      await tx.done;
      if (record) yield { record, thumb: thumb ?? null };
    }
  }

  async clearAll() {
    const stores = [...ALL_STORES, ...LATER_STORES];
    const tx = this.idb.transaction(stores, 'readwrite');
    for (const store of stores) await tx.objectStore(store).clear();
    await tx.done;
  }
}
