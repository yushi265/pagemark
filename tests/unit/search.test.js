import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PagemarkDb } from '../../extension/lib/db.js';
import { searchBookmarks } from '../../extension/lib/search.js';
import { gramsOf, normalizeForSearch, gramsForTerm, truncateUtf8 } from '../../extension/lib/search-index.js';

describe('bigram 索引', () => {
  it('unigram と bigram を作り、空白をまたぐ bigram は作らない', () => {
    expect([...gramsOf('東京 タワー')].sort()).toEqual(['タ', 'タワ', 'ワ', 'ワー', 'ー', '京', '東', '東京'].sort());
  });

  it('全角英数・大文字を NFKC と小文字化でそろえる', () => {
    expect(normalizeForSearch('ＪａｖａＳｃｒｉｐｔ　入門')).toBe('javascript 入門');
  });

  it('検索語は 1 文字ならそのまま、2 文字以上は bigram にする', () => {
    expect(gramsForTerm('京')).toEqual(['京']);
    expect(gramsForTerm('東京都')).toEqual(['東京', '京都']);
  });

  it('UTF-8 で 100KB を超える本文は文字の途中で切らずに詰める', () => {
    const text = 'あ'.repeat(40_000);
    const cut = truncateUtf8(text, 100 * 1024);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(100 * 1024);
    expect(cut.length).toBe(Math.floor((100 * 1024) / 3));
    const emoji = truncateUtf8('a😀', 3);
    expect(emoji).toBe('a');
  });
});

describe('searchBookmarks', () => {
  let db;
  let n = 0;
  const ids = {};
  beforeEach(async () => {
    db = await PagemarkDb.open(`search-${++n}`);
    const put = async (name, url, title, text, createdAt) => {
      ids[name] = (await db.addBookmark({ url, title, createdAt }, { text })).id;
    };
    await put('tokyo', 'https://a.example/tokyo', '東京観光ガイド', '東京タワーとスカイツリーを巡る', 1);
    await put('kyoto', 'https://b.example/kyoto', '京都の寺', '清水寺と金閣寺。東京から新幹線で。', 2);
    await put('tokyoto', 'https://c.example/gov', 'お知らせ', '東京都の発表によると', 3);
    await put('js', 'https://dev.example/javascript-intro', 'JavaScript 入門', 'console.log を使う', 4);
  });
  afterEach(() => db.close());

  it('本文の日本語を部分一致で探せる', async () => {
    expect(await searchBookmarks(db, 'スカイツリー')).toEqual([ids.tokyo]);
  });

  it('bigram がそろっていても連続していなければ当てない（東京 + 京都 ≠ 東京都）', async () => {
    expect(await searchBookmarks(db, '東京都')).toEqual([ids.tokyoto]);
  });

  it('タイトル一致を本文一致より上に並べる', async () => {
    expect(await searchBookmarks(db, '東京')).toEqual([ids.tokyo, ids.tokyoto, ids.kyoto]);
  });

  it('URL でも探せ、大文字小文字・全角半角を区別しない', async () => {
    expect(await searchBookmarks(db, 'ＪＡＶＡＳＣＲＩＰＴ')).toEqual([ids.js]);
    expect(await searchBookmarks(db, 'dev.example')).toEqual([ids.js]);
  });

  it('空白区切りは AND', async () => {
    expect(await searchBookmarks(db, '東京 新幹線')).toEqual([ids.kyoto]);
    expect(await searchBookmarks(db, '東京 存在しない語')).toEqual([]);
  });

  it('1 文字でも探せる', async () => {
    expect(new Set(await searchBookmarks(db, '寺'))).toEqual(new Set([ids.kyoto]));
  });

  it('取り消された検索は結果を返さない', async () => {
    expect(await searchBookmarks(db, '東京タワー', { isCancelled: () => true })).toEqual([]);
  });

  it('2 文字の語は本文を読み直さずに索引だけで答える', async () => {
    await db.idb.clear('texts');
    expect(await searchBookmarks(db, 'ツリ')).toEqual([ids.tokyo]);
  });

  it('空の検索は null（絞り込みなし）', async () => {
    expect(await searchBookmarks(db, '   ')).toBeNull();
  });

  it('タイトルを変えると索引も追従し、削除すると当たらなくなる', async () => {
    await db.updateBookmark(ids.js, { title: 'TypeScript 入門' });
    expect(await searchBookmarks(db, 'typescript')).toEqual([ids.js]);
    await db.deleteBookmark(ids.js);
    expect(await searchBookmarks(db, 'typescript')).toEqual([]);
  });
});
