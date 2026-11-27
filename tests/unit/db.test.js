import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PagemarkDb, DuplicateBookmarkError, ValidationError } from '../../extension/lib/db.js';

let db;
let n = 0;
beforeEach(async () => {
  db = await PagemarkDb.open(`test-${++n}`);
});
afterEach(() => db.close());

const add = (url, extra = {}) => db.addBookmark({ url, title: extra.title ?? url, ...extra }, extra.data);

describe('重複登録の判定', () => {
  it('正規化キーが同じページは新規作成せず、既存を返すエラーにする', async () => {
    const first = await add('https://example.com/a?ref=1');
    const err = await add('https://EXAMPLE.com/a/#x').catch((e) => e);
    expect(err).toBeInstanceOf(DuplicateBookmarkError);
    expect(err.existing.id).toBe(first.id);
    expect(await db.listBookmarks()).toHaveLength(1);
  });

  it('URL から既存ブックマークを引ける', async () => {
    const first = await add('https://example.com/a');
    expect((await db.findBookmarkByUrl('https://example.com/a/?q=2'))?.id).toBe(first.id);
    expect(await db.findBookmarkByUrl('https://example.com/b')).toBeNull();
    expect(await db.findBookmarkByUrl('chrome://newtab')).toBeNull();
  });

  it('URL はブラウザがリンクに使う形（ルートのスラッシュ・空白のエンコード）にそろえて保存する', async () => {
    expect((await add('https://example.com')).url).toBe('https://example.com/');
    expect((await add('https://example.org/a b')).url).toBe('https://example.org/a%20b');
  });

  it('http(s) 以外は登録できない', async () => {
    await expect(add('chrome://settings')).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('フォルダ削除のカスケード', () => {
  it('子孫フォルダとその中のブックマーク（サムネイル・本文・索引・リンク確認も）をまとめて消し、ほかは残す', async () => {
    const top = await db.createFolder({ name: '技術' });
    const child = await db.createFolder({ name: 'JS', parentId: top.id });
    const grandchild = await db.createFolder({ name: 'Node', parentId: child.id });
    const other = await db.createFolder({ name: '料理' });

    const a = await add('https://a.example/', { folderId: top.id, data: { text: 'aaa', thumb: { blob: new Blob(['x']), kind: 'og-image' } } });
    const b = await add('https://b.example/', { folderId: grandchild.id });
    const c = await add('https://c.example/', { folderId: other.id });
    const d = await add('https://d.example/');
    await db.putLinkCheck(a.id, { state: 'ok', status: 200, checkedAt: 1 });

    const stats = await db.folderStats(top.id);
    expect(stats).toMatchObject({ folderCount: 3, subfolderCount: 2, bookmarkCount: 2 });

    const result = await db.deleteFolder(top.id, stats);
    expect(new Set(result.folderIds)).toEqual(new Set([top.id, child.id, grandchild.id]));
    expect(new Set(result.bookmarkIds)).toEqual(new Set([a.id, b.id]));

    expect((await db.listFolders()).map((f) => f.id)).toEqual([other.id]);
    expect((await db.listBookmarks()).map((x) => x.id).sort()).toEqual([c.id, d.id].sort());
    expect(await db.getThumb(a.id)).toBeNull();
    expect(await db.getText(a.id)).toBe('');
    expect(await db.getLinkCheck(a.id)).toBeNull();
    expect(await db.idb.get('grams', a.id)).toBeUndefined();
  });

  it('確認の後で中身が増えていたら消さずに確かめ直させる', async () => {
    const top = await db.createFolder({ name: 'top' });
    await add('https://a.example/', { folderId: top.id });
    const stats = await db.folderStats(top.id);
    await add('https://late.example/', { folderId: top.id });
    await expect(db.deleteFolder(top.id, stats)).rejects.toThrow('確認の後でフォルダの中身が変わりました');
    expect(await db.listBookmarks()).toHaveLength(2);
    expect(await db.listFolders()).toHaveLength(1);
  });

  it('自分自身や子孫の下へは移動できない', async () => {
    const top = await db.createFolder({ name: 'top' });
    const child = await db.createFolder({ name: 'child', parentId: top.id });
    await expect(db.moveFolder(top.id, child.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(db.moveFolder(top.id, top.id)).rejects.toBeInstanceOf(ValidationError);
    await db.moveFolder(child.id, null);
    expect((await db.listFolders()).find((f) => f.id === child.id).parentId).toBeNull();
  });
});

describe('ブックマークの更新', () => {
  it('タイトル・フォルダ・お気に入りを変えられ、存在しないフォルダは拒否する', async () => {
    const f = await db.createFolder({ name: 'f' });
    const bm = await add('https://example.com/');
    const updated = await db.updateBookmark(bm.id, { title: '新しい題', folderId: f.id, favorite: true });
    expect(updated).toMatchObject({ title: '新しい題', folderId: f.id, favorite: true });
    await expect(db.updateBookmark(bm.id, { folderId: 'nope' })).rejects.toThrow();
  });
});

describe('importRecords', () => {
  it('壊れた入力は消去前に弾き、置き換えでも既存データを残す', async () => {
    const keep = await add('https://keep.example/');
    await expect(db.importRecords({ folders: [], entries: [{ record: { url: 'x' } }] }, 'replace')).rejects.toBeInstanceOf(ValidationError);
    expect((await db.listBookmarks()).map((b) => b.id)).toEqual([keep.id]);
  });

  it('書き込み途中で失敗したら置き換えを中止して既存データを残す', async () => {
    const keep = await add('https://keep.example/');
    const bad = { record: { id: 'a', key: 'https://a.example/', url: 'https://a.example/', title: 'a', createdAt: () => {} } };
    await expect(db.importRecords({ folders: [], entries: [bad] }, 'replace')).rejects.toThrow();
    expect((await db.listBookmarks()).map((b) => b.id)).toEqual([keep.id]);
  });
});

describe('表示中と別ページに置き換わったブックマーク', () => {
  it('表示していた URL と違えば、更新も削除もしない', async () => {
    const bm = await add('https://a.example/');
    await expect(db.updateBookmark(bm.id, { title: 'x' }, { expectedUrl: 'https://old.example/' })).rejects.toThrow('置き換えられました');
    await expect(db.deleteBookmark(bm.id, { expectedUrl: 'https://old.example/' })).rejects.toThrow('置き換えられました');
    expect(await db.getBookmark(bm.id)).toMatchObject({ title: 'https://a.example/' });
    await db.deleteBookmark(bm.id, { expectedUrl: 'https://a.example/' });
    expect(await db.getBookmark(bm.id)).toBeUndefined();
  });
});

describe('putLinkCheck', () => {
  it('確かめた URL と今の URL が違えば（置き換え読み込み後など）保存しない', async () => {
    const bm = await add('https://a.example/');
    expect(await db.putLinkCheck(bm.id, { state: 'ok', checkedAt: 1 }, 'https://other.example/')).toBeNull();
    expect(await db.getLinkCheck(bm.id)).toBeNull();
    expect(await db.putLinkCheck(bm.id, { state: 'ok', checkedAt: 1 }, 'https://a.example/')).toMatchObject({ state: 'ok' });
  });
});
