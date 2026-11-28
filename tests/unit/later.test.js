import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDB } from 'idb';
import { PagemarkDb, ConcurrentChangeError, ValidationError } from '../../extension/lib/db.js';
import { exportData, parseExport, importData } from '../../extension/lib/transfer.js';
import { addDismissed, toggleDismissed } from '../../extension/lib/dismissed.js';

let n = 0;
let db;
let other;
beforeEach(async () => {
  db = await PagemarkDb.open(`later-${++n}`);
  other = await PagemarkDb.open(`later-other-${n}`);
});
afterEach(() => {
  db.close();
  other.close();
});

const bytes = new Uint8Array(2000).map((_, i) => i % 251);
const thumb = (kind = 'og-image') => ({ blob: new Blob([bytes], { type: 'image/webp' }), kind, width: 480, height: 270 });
const thumbBytes = async (row) => new Uint8Array(await row.blob.arrayBuffer());

describe('あとで見る', () => {
  it('新しい順に並び、同じページ（? や # だけ違う URL）は 2 度足しても 1 件のまま', async () => {
    const first = await db.addLater({ url: 'https://a.example/x', title: 'A', createdAt: 100 });
    await db.addLater({ url: 'https://b.example/', title: 'B', createdAt: 300 });
    await db.addLater({ url: 'https://c.example/', title: 'C', createdAt: 200 });
    const again = await db.addLater({ url: 'https://a.example/x/?utm=1#top', title: 'A2' });
    expect(first.status).toBe('created');
    expect(again).toEqual({ status: 'exists', item: first.item });
    expect((await db.listLater()).map((l) => l.title)).toEqual(['B', 'C', 'A']);
    expect((await db.findLaterByUrl('https://A.example/x#y'))?.id).toBe(first.item.id);
  });

  it('http(s) 以外は足せない', async () => {
    await expect(db.addLater({ url: 'chrome://settings' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('リンクから足した項目は画像待ちで、開いたときに一度だけ画像とページのタイトルで埋まる', async () => {
    const { item } = await db.addLater({ url: 'https://a.example/', title: '続きを読む', needsThumb: true });
    expect(item).toMatchObject({ needsThumb: true, thumbKind: null, title: '続きを読む' });
    expect(await db.getLaterThumb(item.id)).toBeNull();

    const filled = await db.fillLater(item.id, item.url, { thumb: thumb(), title: '本当の記事名', siteName: 'A サイト' });
    expect(filled).toMatchObject({ needsThumb: false, thumbKind: 'og-image', title: '本当の記事名', siteName: 'A サイト' });
    expect(await thumbBytes(await db.getLaterThumb(item.id))).toEqual(bytes);
    // 2 度目（別のタブで同時に開いた等）は上書きしない。
    expect(await db.fillLater(item.id, item.url, { thumb: thumb('screenshot'), title: '別' })).toBeNull();
    expect((await db.getLater(item.id)).title).toBe('本当の記事名');
  });

  it('取りに行っている間に外された・別ページに置き換わった項目は埋めない', async () => {
    const { item } = await db.addLater({ url: 'https://a.example/', needsThumb: true });
    expect(await db.fillLater(item.id, 'https://other.example/', { thumb: thumb() })).toBeNull();
    await db.removeLater(item.id);
    expect(await db.fillLater(item.id, item.url, { thumb: thumb() })).toBeNull();
    expect(await db.getLaterThumb(item.id)).toBeNull();
  });

  it('画像付きで足した項目は画像待ちにならない', async () => {
    const { item } = await db.addLater({ url: 'https://a.example/', needsThumb: true }, { thumb: thumb('screenshot') });
    expect(item).toMatchObject({ needsThumb: false, thumbKind: 'screenshot' });
  });

  it('「見た」で項目と画像が消える。表示していたのと別のページに置き換わっていたら消さない', async () => {
    const { item } = await db.addLater({ url: 'https://a.example/' }, { thumb: thumb() });
    await expect(db.removeLater(item.id, { expectedUrl: 'https://b.example/' })).rejects.toBeInstanceOf(ConcurrentChangeError);
    expect(await db.listLater()).toHaveLength(1);
    expect(await db.removeLater(item.id, { expectedUrl: item.url })).toBe(true);
    expect(await db.listLater()).toEqual([]);
    expect(await db.getLaterThumb(item.id)).toBeNull();
  });

  it('ブックマークに移すと、タイトル・サイト名・画像を持ったブックマークができ、あとで見るから外れる', async () => {
    const { item } = await db.addLater({ url: 'https://a.example/p', title: '記事', siteName: 'A' }, { thumb: thumb() });
    const { status, bookmark } = await db.moveLaterToBookmark(item.id, { expectedUrl: item.url });
    expect(status).toBe('created');
    expect(bookmark).toMatchObject({ url: item.url, title: '記事', siteName: 'A', thumbKind: 'og-image', folderId: null, tagIds: [] });
    expect(await db.findBookmarkByUrl(item.url)).toEqual(bookmark);
    expect(await thumbBytes(await db.getThumb(bookmark.id))).toEqual(bytes);
    expect(await db.listLater()).toEqual([]);
    expect(await db.getLaterThumb(item.id)).toBeNull();
  });

  it('登録済みのページを移すと、今のブックマークは変えずにあとで見るから外すだけ', async () => {
    const existing = await db.addBookmark({ url: 'https://a.example/p', title: '前からある', favorite: true });
    const { item } = await db.addLater({ url: 'https://a.example/p?ref=x', title: '別名' });
    const { status, bookmark } = await db.moveLaterToBookmark(item.id);
    expect(status).toBe('exists');
    expect(bookmark).toEqual(existing);
    expect(await db.listBookmarks()).toEqual([existing]);
    expect(await db.listLater()).toEqual([]);
  });

  it('画像待ちの項目を移すと、画像なし（サイトのアイコンで代わりにする）のブックマークになる', async () => {
    const { item } = await db.addLater({ url: 'https://a.example/', needsThumb: true });
    const { bookmark } = await db.moveLaterToBookmark(item.id);
    expect(bookmark.thumbKind).toBeNull();
    expect(await db.getThumb(bookmark.id)).toBeNull();
  });

  it('ほかの画面で外された項目は移せず、ブックマークも作らない', async () => {
    const { item } = await db.addLater({ url: 'https://a.example/' });
    await db.removeLater(item.id);
    await expect(db.moveLaterToBookmark(item.id)).rejects.toBeInstanceOf(ConcurrentChangeError);
    expect(await db.listBookmarks()).toEqual([]);
  });

  it('前の版（あとで見るの無い版 3）のデータベースを開き直しても、ブックマークはそのまま残り、あとで見るを使える', async () => {
    const name = `later-v3-${n}`;
    const v3 = await openDB(name, 3, {
      upgrade(d) {
        const bookmarks = d.createObjectStore('bookmarks', { keyPath: 'id' });
        bookmarks.createIndex('key', 'key', { unique: true });
        bookmarks.createIndex('folderId', 'folderId');
        bookmarks.createIndex('createdAt', 'createdAt');
        bookmarks.createIndex('tagIds', 'tagIds', { multiEntry: true });
        d.createObjectStore('folders', { keyPath: 'id' }).createIndex('parentId', 'parentId');
        for (const store of ['thumbs', 'texts', 'links']) d.createObjectStore(store, { keyPath: 'id' });
        d.createObjectStore('grams', { keyPath: 'id' }).createIndex('gram', 'grams', { multiEntry: true });
        d.createObjectStore('tags', { keyPath: 'id' }).createIndex('key', 'key', { unique: true });
        const videos = d.createObjectStore('videos', { keyPath: 'id' });
        videos.createIndex('bookmarkId', 'bookmarkId');
        videos.createIndex('downloadId', 'downloadId');
        d.createObjectStore('handles');
      },
    });
    const old = { id: 'b1', url: 'https://old.example/', key: 'https://old.example/', title: '前から', tagIds: [], folderId: null, createdAt: 1 };
    await v3.put('bookmarks', old);
    v3.close();

    const upgraded = await PagemarkDb.open(name);
    expect(await upgraded.listBookmarks()).toEqual([old]);
    expect((await upgraded.addLater({ url: 'https://new.example/' })).status).toBe('created');
    expect(await upgraded.listLater()).toHaveLength(1);
    upgraded.close();
  });
});

describe('あとで見るの書き出し・読み込み', () => {
  async function exported(source) {
    const { blob, laterCount } = await exportData(source);
    return { parsed: parseExport(await blob.text()), laterCount };
  }

  it('置き換えで往復すると、項目・画像・画像待ちの印が元どおりになる', async () => {
    const a = (await db.addLater({ url: 'https://a.example/', title: 'A', siteName: 'SA' }, { thumb: thumb() })).item;
    const b = (await db.addLater({ url: 'https://b.example/', title: 'B', needsThumb: true })).item;
    await other.addLater({ url: 'https://gone.example/', title: '消える' });
    const { parsed, laterCount } = await exported(db);
    expect(laterCount).toBe(2);
    const result = await importData(other, parsed, 'replace');
    expect(result.later).toBe(2);
    const list = await other.listLater();
    expect(list.map((l) => l.url).sort()).toEqual(['https://a.example/', 'https://b.example/']);
    expect(await other.getLater(a.id)).toEqual(a);
    expect(await other.getLater(b.id)).toEqual(b);
    expect(await thumbBytes(await other.getLaterThumb(a.id))).toEqual(bytes);
    expect(await other.getLaterThumb(b.id)).toBeNull();
  });

  it('追加では、手元にあるページを残し、無いページだけを新しい ID で足す', async () => {
    const mine = (await other.addLater({ url: 'https://a.example/', title: '手元' })).item;
    await db.addLater({ url: 'https://a.example/?x=1', title: 'ファイル' });
    const fileB = (await db.addLater({ url: 'https://b.example/', title: 'B' }, { thumb: thumb() })).item;
    const result = await importData(other, (await exported(db)).parsed, 'add');
    expect(result.later).toBe(1);
    const list = await other.listLater();
    expect(list.find((l) => l.key === mine.key)).toEqual(mine);
    const added = list.find((l) => l.url === 'https://b.example/');
    expect(added.id).not.toBe(fileB.id);
    expect(await thumbBytes(await other.getLaterThumb(added.id))).toEqual(bytes);
  });

  it('あとで見るの無い古いファイルは読め、置き換えでも手元のあとで見るとその画像を消さない', async () => {
    const mine = (await other.addLater({ url: 'https://keep.example/', title: '残る' }, { thumb: thumb() })).item;
    const old = { format: 'pagemark', version: 3, folders: [], bookmarks: [{ url: 'https://x.example/', title: 'X' }] };
    const parsed = parseExport(JSON.stringify(old));
    expect(parsed.later).toBeNull();
    await importData(other, parsed, 'replace');
    expect(await other.listLater()).toEqual([mine]);
    expect(await thumbBytes(await other.getLaterThumb(mine.id))).toEqual(bytes);
    expect((await other.listBookmarks()).map((b) => b.url)).toEqual(['https://x.example/']);
  });

  it('壊れた項目は飛ばし、読めない画像は画像待ちに戻し、重なった ID は振り直す', async () => {
    const file = {
      format: 'pagemark',
      version: 3,
      folders: [],
      bookmarks: [],
      later: [
        { id: 'same', url: 'https://a.example/', title: 'A', thumbnail: { kind: 'og-image', data: '%%%not-base64' } },
        { id: 'same', url: 'https://b.example/', title: 'B' },
        { id: 'x', url: 'javascript:alert(1)' },
        null,
      ],
    };
    const parsed = parseExport(JSON.stringify(file));
    expect(parsed.invalid).toHaveLength(2);
    expect(parsed.later).toHaveLength(2);
    expect(parsed.later[0].record).toMatchObject({ thumbKind: null, needsThumb: true });
    expect(new Set(parsed.later.map((l) => l.record.id)).size).toBe(2);
    await importData(other, parsed, 'replace');
    expect((await other.listLater()).map((l) => l.url).sort()).toEqual(['https://a.example/', 'https://b.example/']);
  });

  it('later が配列でないファイルは壊れているとして読まない', () => {
    expect(() => parseExport(JSON.stringify({ format: 'pagemark', version: 3, folders: [], bookmarks: [], later: {} }))).toThrow(ValidationError);
  });
});

describe('カードの×', () => {
  it('付けるだけで、すでに付いている×の日付は変えない（切り替えのように外さない）', () => {
    const page = { url: 'https://a.example/p', title: 'A' };
    const { list: once } = toggleDismissed({}, page, 100);
    expect(addDismissed(once, page, 200)).toBe(once);
    const added = addDismissed({}, page, 300);
    expect(Object.values(added)).toEqual([{ url: page.url, title: 'A', at: 300 }]);
    expect(addDismissed({}, { url: 'chrome://x' })).toEqual({});
  });
});
