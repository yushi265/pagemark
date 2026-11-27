import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDB } from '../../extension/vendor/idb.js';
import { PagemarkDb, ValidationError } from '../../extension/lib/db.js';
import { searchBookmarks } from '../../extension/lib/search.js';
import { exportData, parseExport, importData } from '../../extension/lib/transfer.js';
import { runBackup } from '../../extension/lib/backup.js';
import { filterBookmarks, ROOT, tagCounts } from '../../extension/lib/bookmark-filter.js';
import { splitTagInput, cleanTagName, tagChanges } from '../../extension/lib/tags.js';

let n = 0;
let db;
beforeEach(async () => {
  db = await PagemarkDb.open(`tags-${++n}`);
});
afterEach(() => db.close());

const add = (url, extra = {}) => db.addBookmark({ url, title: extra.title ?? url, ...extra }, { text: extra.text ?? '' });
const tagNamesOf = async (id) => {
  const names = new Map((await db.listTags()).map((t) => [t.id, t.name]));
  return (await db.getBookmark(id)).tagIds.map((t) => names.get(t)).sort();
};

describe('タグの名前', () => {
  it('カンマ・全角カンマ・読点で区切り、前後の空白と空の要素を捨てる', () => {
    expect(splitTagInput(' 料理, レシピ，旅行、 ,  ')).toEqual(['料理', 'レシピ', '旅行']);
  });

  it('空白だけの名前は名前にならない', () => {
    expect(cleanTagName('   ')).toBeNull();
  });
});

describe('ブックマークへのタグ付け', () => {
  it('登録時に複数のタグを名前で付けられ、無い名前は作られる', async () => {
    const a = await add('https://a.example/', { tags: ['料理', 'レシピ'] });
    expect(await tagNamesOf(a.id)).toEqual(['レシピ', '料理'].sort());
    expect((await db.listTags()).map((t) => t.name).sort()).toEqual(['レシピ', '料理']);
  });

  it('全角半角・大文字小文字だけ違う名前は同じタグとして扱う', async () => {
    const a = await add('https://a.example/', { tags: ['JavaScript'] });
    const b = await add('https://b.example/', { tags: ['ｊａｖａｓｃｒｉｐｔ', 'javascript'] });
    expect(await db.listTags()).toHaveLength(1);
    expect((await db.getBookmark(b.id)).tagIds).toEqual((await db.getBookmark(a.id)).tagIds);
  });

  it('編集でタグを付け外しできる', async () => {
    const a = await add('https://a.example/', { tags: ['料理'] });
    const [cooking] = await db.listTags();
    await db.updateBookmark(a.id, { tags: { add: ['旅行', '温泉'], remove: [cooking.id] } });
    expect(await tagNamesOf(a.id)).toEqual(['旅行', '温泉'].sort());
    const now = (await db.getBookmark(a.id)).tagIds;
    await db.updateBookmark(a.id, { tags: { add: [], remove: now } });
    expect(await tagNamesOf(a.id)).toEqual([]);
    // 外したタグそのものは管理画面で使えるよう残る。
    expect((await db.listTags()).map((t) => t.name).sort()).toEqual(['旅行', '料理', '温泉'].sort());
  });

  it('画面に出したタグと入力から、外すタグの ID と足す名前だけを求める', () => {
    const shown = [{ id: 't1', name: '料理' }, { id: 't2', name: '旅行' }];
    expect(tagChanges(shown, ['旅行', 'りょうり', 'ﾘｮｺｳ'])).toEqual({ add: ['りょうり', 'ﾘｮｺｳ'], remove: ['t1'] });
    expect(tagChanges(shown, ['旅行', '料理'])).toBeNull();
  });

  it('編集中に別の画面で名前を変えられたタグは、別のタグを足して保存しても外れず、古い名前でも作り直さない', async () => {
    const a = await add('https://a.example/', { tags: ['旅行'] });
    const [travel] = await db.listTags();
    const shown = [{ id: travel.id, name: '旅行' }];
    await db.renameTag(travel.id, '出張');
    await db.updateBookmark(a.id, { tags: tagChanges(shown, ['旅行', 'メモ']) });
    expect(await tagNamesOf(a.id)).toEqual(['メモ', '出張'].sort());
    expect((await db.listTags()).map((t) => t.name).sort()).toEqual(['メモ', '出張'].sort());
  });

  it('編集中に別の画面で統合されたタグは、保存しても統合先のまま残る', async () => {
    const a = await add('https://a.example/', { tags: ['JS'] });
    await add('https://b.example/', { tags: ['JavaScript'] });
    const tags = await db.listTags();
    const js = tags.find((t) => t.name === 'JS');
    const full = tags.find((t) => t.name === 'JavaScript');
    const shown = [{ id: js.id, name: 'JS' }];
    await db.mergeTags(js.id, full.id);
    await db.updateBookmark(a.id, { tags: tagChanges(shown, ['JS', 'メモ']) });
    expect(await tagNamesOf(a.id)).toEqual(['JavaScript', 'メモ'].sort());
    expect((await db.listTags()).map((t) => t.name)).not.toContain('JS');
  });

  it('タグ以外を変える編集では付いているタグを変えない', async () => {
    const a = await add('https://a.example/', { tags: ['料理'] });
    await db.updateBookmark(a.id, { title: '新しい題' });
    expect(await tagNamesOf(a.id)).toEqual(['料理']);
  });
});

describe('タグの管理', () => {
  it('作成した直後のタグはどのブックマークにも付いていない', async () => {
    const tag = await db.createTag('  あとで読む ');
    expect(tag.name).toBe('あとで読む');
    expect(await db.listTags()).toEqual([tag]);
    await expect(db.createTag('あとで読む')).rejects.toBeInstanceOf(ValidationError);
    await expect(db.createTag(' ')).rejects.toBeInstanceOf(ValidationError);
  });

  it('名前を変えると、付いているすべてのブックマークに新しい名前で出る', async () => {
    const a = await add('https://a.example/', { tags: ['料理'] });
    const b = await add('https://b.example/', { tags: ['料理', '旅行'] });
    const [cooking] = (await db.listTags()).filter((t) => t.name === '料理');
    await db.renameTag(cooking.id, 'レシピ');
    expect(await tagNamesOf(a.id)).toEqual(['レシピ']);
    expect(await tagNamesOf(b.id)).toEqual(['レシピ', '旅行'].sort());
  });

  it('既にある名前への変更は断り、統合を案内する', async () => {
    await add('https://a.example/', { tags: ['料理', 'レシピ'] });
    const [cooking] = (await db.listTags()).filter((t) => t.name === '料理');
    await expect(db.renameTag(cooking.id, 'ﾚｼﾋﾟ')).rejects.toThrow(/統合/);
    // 自分自身の表記を変えるだけなら通す。
    await db.renameTag(cooking.id, '料理 ');
  });

  it('削除すると、付いていたブックマークすべてから外れ、ブックマーク自体は残る', async () => {
    const a = await add('https://a.example/', { tags: ['料理', '旅行'] });
    const b = await add('https://b.example/', { tags: ['料理'] });
    const [cooking] = (await db.listTags()).filter((t) => t.name === '料理');
    expect(await db.deleteTag(cooking.id)).toEqual({ bookmarkCount: 2 });
    expect(await tagNamesOf(a.id)).toEqual(['旅行']);
    expect(await tagNamesOf(b.id)).toEqual([]);
    expect(await db.listBookmarks()).toHaveLength(2);
    expect((await db.listTags()).map((t) => t.name)).toEqual(['旅行']);
  });

  it('統合すると、元のタグが付いていた項目に統合先が付き（重複なし）、元のタグは消える', async () => {
    const a = await add('https://a.example/', { tags: ['JS'] });
    const b = await add('https://b.example/', { tags: ['JS', 'JavaScript'] });
    const c = await add('https://c.example/', { tags: ['JavaScript'] });
    const tags = await db.listTags();
    const js = tags.find((t) => t.name === 'JS');
    const full = tags.find((t) => t.name === 'JavaScript');
    expect((await db.mergeTags(js.id, full.id)).bookmarkCount).toBe(2);
    expect((await db.getBookmark(a.id)).tagIds).toEqual([full.id]);
    expect((await db.getBookmark(b.id)).tagIds).toEqual([full.id]);
    expect((await db.getBookmark(c.id)).tagIds).toEqual([full.id]);
    expect((await db.listTags()).map((t) => t.name)).toEqual(['JavaScript']);
    await expect(db.mergeTags(full.id, full.id)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('タグを含む検索', () => {
  it('タグ名で探せ、タグ名を変えると新しい名前で探せる', async () => {
    const a = await add('https://a.example/', { title: 'カレーの作り方', tags: ['スパイス料理'] });
    await add('https://b.example/', { title: '別のページ' });
    expect(await searchBookmarks(db, 'スパイス')).toEqual([a.id]);
    const [tag] = await db.listTags();
    await db.renameTag(tag.id, 'エスニック');
    expect(await searchBookmarks(db, 'スパイス')).toEqual([]);
    expect(await searchBookmarks(db, 'エスニック')).toEqual([a.id]);
  });

  it('複数語は、タグと本文にまたがっていてもすべて含むものだけ', async () => {
    const a = await add('https://a.example/', { title: '鍋の記事', tags: ['冬'] });
    await add('https://b.example/', { title: '鍋の記事 2' });
    await add('https://c.example/', { title: '夏の記事', tags: ['冬'] });
    expect(await searchBookmarks(db, '鍋 冬')).toEqual([a.id]);
  });

  it('1 文字の語でもタグで当たる', async () => {
    const a = await add('https://a.example/', { title: 'x', tags: ['猫'] });
    expect(await searchBookmarks(db, '猫')).toEqual([a.id]);
  });
});

describe('絞り込み', () => {
  it('タグ（複数は AND）・フォルダ・お気に入りを組み合わせられる', async () => {
    const folder = await db.createFolder({ name: 'F' });
    const a = await add('https://a.example/', { tags: ['料理', '旅行'], folderId: folder.id, favorite: true });
    const b = await add('https://b.example/', { tags: ['料理'], folderId: folder.id });
    const c = await add('https://c.example/', { tags: ['料理', '旅行'] });
    const tags = new Map((await db.listTags()).map((t) => [t.name, t.id]));
    const all = new Map((await db.listBookmarks()).map((x) => [x.id, x]));
    const ids = (opts) => filterBookmarks(all, opts).map((x) => x.id).sort();
    expect(ids({ tagIds: [tags.get('料理')] })).toEqual([a.id, b.id, c.id].sort());
    expect(ids({ tagIds: [tags.get('料理'), tags.get('旅行')] })).toEqual([a.id, c.id].sort());
    expect(ids({ tagIds: [tags.get('旅行')], folder: folder.id })).toEqual([a.id]);
    expect(ids({ tagIds: [tags.get('旅行')], folder: ROOT })).toEqual([c.id]);
    expect(ids({ tagIds: [tags.get('料理')], favOnly: true })).toEqual([a.id]);
    // 検索中はフォルダを問わず、タグとお気に入りでは絞る。
    expect(ids({ searchIds: [c.id, b.id], tagIds: [tags.get('旅行')], folder: folder.id })).toEqual([c.id]);
    expect(tagCounts(all).get(tags.get('料理'))).toBe(3);
  });
});

describe('書き出し・読み込みとバックアップのタグ', () => {
  async function seedTagged(source) {
    const a = await source.addBookmark({ url: 'https://a.example/', title: 'A', tags: ['料理', '旅行'] });
    const b = await source.addBookmark({ url: 'https://b.example/', title: 'B', tags: ['料理'] });
    await source.createTag('未使用');
    return { a, b };
  }

  async function namesByUrl(target) {
    const names = new Map((await target.listTags()).map((t) => [t.id, t.name]));
    const out = {};
    for (const b of await target.listBookmarks()) out[b.url] = b.tagIds.map((id) => names.get(id)).sort();
    return out;
  }

  it('置き換えで往復すると、付いているタグと使っていないタグが元どおりになり、タグで検索できる', async () => {
    const { a } = await seedTagged(db);
    const dst = await PagemarkDb.open(`tags-dst-${n}`);
    try {
      const { blob } = await exportData(db);
      const json = JSON.parse(await blob.text());
      expect(json.version).toBeGreaterThanOrEqual(2);
      expect(json.bookmarks.find((x) => x.url === 'https://a.example/').tags.sort()).toEqual(['旅行', '料理'].sort());
      await importData(dst, parseExport(await blob.text()), 'replace');
      expect(await namesByUrl(dst)).toEqual({ 'https://a.example/': ['旅行', '料理'].sort(), 'https://b.example/': ['料理'] });
      const srcTags = (await db.listTags()).map(({ name, createdAt }) => ({ name, createdAt }));
      const dstTags = (await dst.listTags()).map(({ name, createdAt }) => ({ name, createdAt }));
      expect(dstTags.sort((x, y) => x.name.localeCompare(y.name))).toEqual(srcTags.sort((x, y) => x.name.localeCompare(y.name)));
      expect(await searchBookmarks(dst, '旅行')).toEqual([a.id]);
    } finally {
      dst.close();
    }
  });

  it('追加の読み込みでは、同じ名前の既存タグにまとめて二重に作らない', async () => {
    await seedTagged(db);
    const dst = await PagemarkDb.open(`tags-add-${n}`);
    try {
      await dst.addBookmark({ url: 'https://z.example/', title: 'Z', tags: ['りょうり'] });
      await dst.createTag('料理');
      const { blob } = await exportData(db);
      await importData(dst, parseExport(await blob.text()), 'add');
      expect((await dst.listTags()).map((t) => t.name).sort()).toEqual(['りょうり', '未使用', '旅行', '料理'].sort());
      expect((await namesByUrl(dst))['https://b.example/']).toEqual(['料理']);
    } finally {
      dst.close();
    }
  });

  it('タグの無い版 1 のファイルも読める', async () => {
    const parsed = parseExport({ format: 'pagemark', version: 1, folders: [], bookmarks: [{ id: 'x', url: 'https://x.example/', title: 'X' }] });
    await importData(db, parsed, 'replace');
    expect((await db.listBookmarks())[0].tagIds).toEqual([]);
  });

  it('定期バックアップのファイルにもタグが入り、そこから戻せる', async () => {
    await seedTagged(db);
    const saved = [];
    const downloads = {
      onChanged: { addListener: () => {}, removeListener: () => {} },
      download: async (opts) => {
        saved.push(opts.url);
        return 1;
      },
      search: async () => [{ id: 1, state: 'complete', filename: '/d/pagemark-backup/x.json', byExtensionId: 'EXT', startTime: 's', exists: true }],
      removeFile: async () => {},
      erase: async () => {},
    };
    const storage = { data: {}, get: async (k) => (k in storage.data ? { [k]: storage.data[k] } : {}), set: async (o) => Object.assign(storage.data, o) };
    const result = await runBackup({
      createExport: () => exportData(db),
      downloads,
      storage,
      settings: { backupIntervalHours: 24, backupKeep: 7 },
      extensionId: 'EXT',
      downloadTimeoutMs: 10,
    });
    expect(result.ok).toBe(true);
    const json = Buffer.from(saved[0].split(',')[1], 'base64').toString('utf8');
    const dst = await PagemarkDb.open(`tags-backup-${n}`);
    try {
      await importData(dst, parseExport(json), 'replace');
      expect(await namesByUrl(dst)).toEqual({ 'https://a.example/': ['旅行', '料理'].sort(), 'https://b.example/': ['料理'] });
      expect((await dst.listTags()).map((t) => t.name)).toContain('未使用');
    } finally {
      dst.close();
    }
  });
});

describe('版 1 からの更新', () => {
  it('既存のブックマークは消えずに、タグなしとして読める', async () => {
    const name = `tags-upgrade-${n}`;
    const v1 = await openDB(name, 1, {
      upgrade(raw) {
        const bookmarks = raw.createObjectStore('bookmarks', { keyPath: 'id' });
        bookmarks.createIndex('key', 'key', { unique: true });
        bookmarks.createIndex('folderId', 'folderId');
        bookmarks.createIndex('createdAt', 'createdAt');
        raw.createObjectStore('folders', { keyPath: 'id' }).createIndex('parentId', 'parentId');
        for (const s of ['thumbs', 'texts', 'links']) raw.createObjectStore(s, { keyPath: 'id' });
        raw.createObjectStore('grams', { keyPath: 'id' }).createIndex('gram', 'grams', { multiEntry: true });
      },
    });
    await v1.put('bookmarks', { id: 'old', url: 'https://old.example/', key: 'https://old.example/', title: '古い', folderId: null, favorite: false, createdAt: 1, updatedAt: 1, thumbKind: null });
    v1.close();
    const upgraded = await PagemarkDb.open(name);
    try {
      expect(await upgraded.getBookmark('old')).toMatchObject({ title: '古い', tagIds: [] });
      await upgraded.updateBookmark('old', { tags: { add: ['あとで'], remove: [] } });
      expect((await upgraded.listTags()).map((t) => t.name)).toEqual(['あとで']);
    } finally {
      upgraded.close();
    }
  });
});

describe('確認した対象と違うときのタグの削除・統合', () => {
  it('確認の後で同じタグが別のブックマークに付いたら、削除も統合もせずに知らせる', async () => {
    const a = await add('https://a.example/', { tags: ['料理'] });
    const [cooking] = await db.listTags();
    const target = await db.createTag('レシピ');
    const confirmed = [a.id];
    const b = await add('https://b.example/', { tags: ['料理'] });
    await expect(db.deleteTag(cooking.id, { expectedBookmarkIds: confirmed })).rejects.toThrow(/確かめ直して/);
    await expect(db.mergeTags(cooking.id, target.id, { expectedBookmarkIds: confirmed })).rejects.toThrow(/確かめ直して/);
    expect(await tagNamesOf(b.id)).toEqual(['料理']);
    expect(await db.deleteTag(cooking.id, { expectedBookmarkIds: [a.id, b.id] })).toEqual({ bookmarkCount: 2 });
  });
});
