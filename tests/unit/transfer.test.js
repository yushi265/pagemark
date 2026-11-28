import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PagemarkDb, ValidationError } from '../../extension/lib/db.js';
import { exportData, parseExport, importData } from '../../extension/lib/transfer.js';
import { searchBookmarks } from '../../extension/lib/search.js';

let n = 0;
let src;
let dst;
beforeEach(async () => {
  src = await PagemarkDb.open(`transfer-src-${++n}`);
  dst = await PagemarkDb.open(`transfer-dst-${n}`);
});
afterEach(() => {
  src.close();
  dst.close();
});

async function seed(db) {
  const parent = await db.createFolder({ name: '親' });
  const child = await db.createFolder({ name: '子', parentId: parent.id });
  const bytes = new Uint8Array(3000).map((_, i) => i % 251);
  const a = await db.addBookmark(
    { url: 'https://a.example/page?x=1', title: '富士山の記事', folderId: child.id, favorite: true, siteName: 'A' },
    { text: '本文に浅間神社', thumb: { blob: new Blob([bytes], { type: 'image/webp' }), kind: 'og-image', width: 480, height: 270 } },
  );
  const b = await db.addBookmark({ url: 'https://b.example/', title: 'B' });
  await db.putLinkCheck(a.id, { state: 'redirect', status: 200, location: 'https://c.example/', method: 'HEAD', checkedAt: 123 });
  return { parent, child, a, b, bytes };
}

async function roundTrip(settings = null) {
  const { blob } = await exportData(src, { settings });
  return parseExport(await blob.text());
}

describe('JSON 書き出し・読み込み', () => {
  it('置き換えで往復するとフォルダ・ブックマーク・本文・サムネイル・リンク確認が元どおりになり、検索もできる', async () => {
    const s = await seed(src);
    await dst.addBookmark({ url: 'https://old.example/', title: '消える' });
    const result = await importData(dst, await roundTrip(), 'replace');
    expect(result.added).toBe(2);

    expect((await dst.listFolders()).sort((x, y) => x.name.localeCompare(y.name))).toEqual(
      [s.parent, s.child].sort((x, y) => x.name.localeCompare(y.name)),
    );
    const list = await dst.listBookmarks();
    expect(list.map((x) => x.url).sort()).toEqual(['https://a.example/page?x=1', 'https://b.example/']);
    const a = await dst.getBookmark(s.a.id);
    expect(a).toEqual(s.a);
    expect(await dst.getText(s.a.id)).toBe('本文に浅間神社');
    const thumb = await dst.getThumb(s.a.id);
    expect(thumb).toMatchObject({ kind: 'og-image', width: 480, height: 270 });
    expect(new Uint8Array(await thumb.blob.arrayBuffer())).toEqual(s.bytes);
    expect(thumb.blob.type).toBe('image/webp');
    expect(await dst.getLinkCheck(s.a.id)).toMatchObject({ state: 'redirect', location: 'https://c.example/', checkedAt: 123 });
    expect(await searchBookmarks(dst, '浅間神社')).toEqual([s.a.id]);
  });

  it('保存状態のすべて（ブックマーク全項目・フォルダ・本文・サムネイル・リンク確認・設定）が往復で一致する', async () => {
    await seed(src);
    await src.addBookmark({ url: 'https://plain.example/', title: '画像なし' });
    const settings = { backupIntervalHours: 72, backupKeep: 3, toolbarOpens: 'popup', visitGapDays: [3, 14, 60], hideDismissedHosts: ['news.example'] };
    const parsed = await roundTrip(settings);
    expect(parsed.settings).toEqual(settings);
    await importData(dst, parsed, 'replace');

    const dump = async (db) => {
      const out = { folders: (await db.listFolders()).sort((a, b) => a.id.localeCompare(b.id)), bookmarks: [] };
      for (const b of (await db.listBookmarks()).sort((a, b) => a.id.localeCompare(b.id))) {
        const thumb = await db.getThumb(b.id);
        const link = await db.getLinkCheck(b.id);
        out.bookmarks.push({
          record: b,
          text: await db.getText(b.id),
          thumb: thumb && { kind: thumb.kind, width: thumb.width, height: thumb.height, type: thumb.blob.type, bytes: [...new Uint8Array(await thumb.blob.arrayBuffer())] },
          link,
          grams: (await db.idb.get('grams', b.id)).grams.sort(),
        });
      }
      return out;
    };
    expect(await dump(dst)).toEqual(await dump(src));
  });

  it('追加では既存を残し、同じページは飛ばす', async () => {
    await seed(src);
    const mine = await dst.addBookmark({ url: 'https://b.example/?ref=mine', title: '手元の B' });
    const result = await importData(dst, await roundTrip(), 'add');
    expect(result.added).toBe(1);
    expect(result.skipped).toEqual(['https://b.example/']);
    const list = await dst.listBookmarks();
    expect(list).toHaveLength(2);
    expect(list.find((x) => x.key === 'https://b.example/').id).toBe(mine.id);
  });

  it('同じファイルを 2 回追加しても重複しない', async () => {
    await seed(src);
    const parsed = await roundTrip();
    await importData(dst, parsed, 'add');
    const again = await importData(dst, parsed, 'add');
    expect(again.added).toBe(0);
    expect(await dst.listBookmarks()).toHaveLength(2);
    expect(await dst.listFolders()).toHaveLength(2);
  });

  it('pagemark 以外のファイルや壊れた JSON は読まない', () => {
    expect(() => parseExport('{')).toThrow(ValidationError);
    expect(() => parseExport('{"format":"other"}')).toThrow(ValidationError);
    expect(() => parseExport({ format: 'pagemark', version: 99, folders: [], bookmarks: [] })).toThrow(ValidationError);
  });

  it('循環するフォルダの親子関係は切り、重複するブックマーク ID は振り直し、扱えない日時は今にする', () => {
    const parsed = parseExport({
      format: 'pagemark',
      version: 1,
      folders: [
        { id: 'a', name: 'A', parentId: 'b' },
        { id: 'b', name: 'B', parentId: 'a' },
        { id: 'c', name: 'C', parentId: 'c' },
      ],
      bookmarks: [
        { id: 'x', url: 'https://one.example/', title: '1', createdAt: 1e20 },
        { id: 'x', url: 'https://two.example/', title: '2' },
      ],
    });
    const parents = Object.fromEntries(parsed.folders.map((f) => [f.id, f.parentId]));
    expect(parents.c).toBeNull();
    expect(parents.a === null || parents.b === null).toBe(true);
    const [one, two] = parsed.entries.map((e) => e.record);
    expect(one.id).toBe('x');
    expect(two.id).not.toBe('x');
    expect(Math.abs(one.createdAt - Date.now())).toBeLessThan(5000);
  });

  it('循環にぶら下がっているだけのフォルダは元の親の下に残す', () => {
    const parsed = parseExport({
      format: 'pagemark',
      version: 1,
      folders: [
        { id: 'c', name: 'C', parentId: 'a' },
        { id: 'a', name: 'A', parentId: 'b' },
        { id: 'b', name: 'B', parentId: 'a' },
      ],
      bookmarks: [],
    });
    const parents = Object.fromEntries(parsed.folders.map((f) => [f.id, f.parentId]));
    expect(parents.c).toBe('a');
    expect([parents.a, parents.b].filter((p) => p === null)).toHaveLength(1);
  });

  it('訪問の区切りが無い古いファイルの設定は既定の区切りで、壊れた区切りは既定に戻して読む', () => {
    const old = parseExport({ format: 'pagemark', version: 3, folders: [], bookmarks: [], settings: { backupIntervalHours: 72, backupKeep: 3, toolbarOpens: 'popup' } });
    expect(old.settings).toEqual({ backupIntervalHours: 72, backupKeep: 3, toolbarOpens: 'popup', visitGapDays: [7, 30, 90], hideDismissedHosts: [] });
    const broken = parseExport({ format: 'pagemark', version: 3, folders: [], bookmarks: [], settings: { visitGapDays: [30, -7, 'x'] } });
    expect(broken.settings.visitGapDays).toEqual([7, 30, 90]);
  });

  it('空文字の親フォルダ ID はルート扱いにする', () => {
    const parsed = parseExport({ format: 'pagemark', version: 1, folders: [{ id: 'a', name: 'A', parentId: '' }], bookmarks: [] });
    expect(parsed.folders[0].parentId).toBeNull();
  });

  it('書き出し中に項目が変わったら、混ざった書き出しを作らずに中止する', async () => {
    const s = await seed(src);
    const snapshot = await src.snapshotIndex();
    await src.updateBookmark(s.b.id, { title: '途中で変更' });
    const entries = src.iterateBookmarkEntries(snapshot.bookmarks);
    await expect((async () => {
      for await (const _ of entries) {
        // 読み切るだけ
      }
    })()).rejects.toThrow('書き出し中にデータが変わりました');
  });

  it('一覧の固定項目と区別できないフォルダ ID は読まず、空のブックマーク ID は振り直す', () => {
    for (const id of ['', '__all', '__root']) {
      expect(() => parseExport({ format: 'pagemark', version: 1, folders: [{ id, name: 'X' }], bookmarks: [] })).toThrow(ValidationError);
    }
    const parsed = parseExport({ format: 'pagemark', version: 1, folders: [], bookmarks: [{ id: '', url: 'https://a.example/' }] });
    expect(parsed.entries[0].record.id).not.toBe('');
  });

  it('同じ ID のフォルダが複数あるファイルは読まない', () => {
    expect(() =>
      parseExport({ format: 'pagemark', version: 1, folders: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }], bookmarks: [] }),
    ).toThrow(ValidationError);
  });

  it('URL が不正な項目だけ飛ばし、存在しないフォルダ参照はフォルダなしにする', () => {
    const parsed = parseExport({
      format: 'pagemark',
      version: 1,
      folders: [],
      bookmarks: [
        { url: 'javascript:alert(1)', title: 'x' },
        { url: 'https://ok.example/', title: 'ok', folderId: 'missing' },
      ],
    });
    expect(parsed.invalid).toEqual(['javascript:alert(1)']);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].record.folderId).toBeNull();
  });
});
