import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PagemarkDb, ValidationError } from '../../extension/lib/db.js';
import { normalizeUrl } from '../../extension/lib/url.js';
import {
  parseDismissed,
  toggleDismissed,
  dismissedEntry,
  removeDismissed,
  mergeDismissed,
  dismissedEntries,
} from '../../extension/lib/dismissed.js';
import { badgeFor } from '../../extension/lib/badge.js';
import { exportData, parseExport, importData } from '../../extension/lib/transfer.js';
import { sanitizeSettings, hidesDismissedOn, setHideDismissedOn, saveSettings, loadSettings } from '../../extension/lib/settings.js';
import { isDismissedLink, siteRuleFor } from '../../extension/lib/link-dim.js';

const PAGE = 'https://news.example/articles/42';

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(key) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(values) {
      Object.assign(data, structuredClone(values));
    },
  };
}

describe('×の一覧', () => {
  it('ブックマークと同じく、? 以降と # 以降を無視して同じページとみなす', () => {
    const { list } = toggleDismissed({}, { url: `${PAGE}?utm_source=x#comments`, title: '記事' }, 1000);
    expect(Object.keys(list)).toEqual([normalizeUrl(PAGE)]);
    expect(dismissedEntry(list, `${PAGE}/?page=2`)).toMatchObject({ title: '記事', at: 1000 });
    expect(dismissedEntry(list, 'https://news.example/articles/43')).toBeNull();
  });

  it('同じ操作で付けて外せる', () => {
    const first = toggleDismissed({}, { url: PAGE, title: '記事' }, 1000);
    expect(first.entry).toEqual({ url: PAGE, title: '記事', at: 1000 });
    const second = toggleDismissed(first.list, { url: `${PAGE}#top`, title: '記事' }, 2000);
    expect(second.entry).toBeNull();
    expect(second.list).toEqual({});
  });

  it('http(s) 以外のページには付けない', () => {
    const { list, entry } = toggleDismissed({}, { url: 'chrome://settings', title: '設定' });
    expect(entry).toBeNull();
    expect(list).toEqual({});
  });

  it('一覧から外すと、そのページだけが消える', () => {
    let { list } = toggleDismissed({}, { url: PAGE, title: 'A' }, 1);
    ({ list } = toggleDismissed(list, { url: 'https://b.example/', title: 'B' }, 2));
    expect(dismissedEntries(removeDismissed(list, normalizeUrl(PAGE))).map((e) => e.title)).toEqual(['B']);
  });

  it('壊れた記録や同じページの重なりは、URL から引き直して新しい方を 1 件残す', () => {
    const list = parseDismissed([
      { url: PAGE, title: '古い', at: 1 },
      { url: `${PAGE}?x=1`, title: '新しい', at: 5 },
      { url: 'javascript:alert(1)', title: 'x', at: 1 },
      { title: 'URL なし' },
      null,
    ]);
    expect(list).toEqual({ [normalizeUrl(PAGE)]: { url: `${PAGE}?x=1`, title: '新しい', at: 5 } });
  });
});

describe('バッジ', () => {
  const visits = { count: 3, lastVisitTime: 0 };

  it('×は訪問回数・動画・登録済みより優先して灰色の×を出す', () => {
    const badge = badgeFor({
      supported: true,
      visits,
      bookmark: { id: 'b' },
      media: [{ status: 'ready' }],
      dismissed: { url: PAGE, title: '記事', at: new Date(2026, 10, 28).getTime() },
    });
    expect(badge.text).toBe('×');
    expect(badge.colors.background).toBe('#6b7280');
    expect(badge.saved).toBe(true);
    expect(badge.title).toContain('×を付けたページです（2026/11/28 に付けました）');
    expect(badge.title).toContain('登録済み');
  });

  it('×が無ければ、訪問表示（前回からの間隔の色）と動画の表示に任せる', () => {
    const plain = badgeFor({ supported: true, visits, bookmark: null, media: [], dismissed: null }, { now: Date.now() });
    expect(plain.text).toBe('4');
    expect(plain.colors.background).not.toBe('#6b7280');
    const video = badgeFor({ supported: true, visits, bookmark: null, media: [{ status: 'ready' }], dismissed: null }, { now: Date.now() });
    expect(video.text).toBe('▶4');
    expect(video.colors.background).toBe(plain.colors.background);
  });
});

describe('リンクを薄くする判定', () => {
  const keys = new Set([normalizeUrl(PAGE)]);
  const judge = (pageKey) => ({ keys, pageKey, keyOf: normalizeUrl });

  it('×のページへのリンクは、クエリやハッシュが違っても薄くする', () => {
    expect(isDismissedLink(`${PAGE}?ref=top#c`, judge('https://news.example/'))).toBe(true);
    expect(isDismissedLink(`${PAGE}/`, judge('https://news.example/'))).toBe(true);
  });

  it('×の無いページ、http(s) 以外、×のページ自身の中のページ内リンクは薄くしない', () => {
    expect(isDismissedLink('https://news.example/articles/43', judge('https://news.example/'))).toBe(false);
    expect(isDismissedLink('mailto:a@example.com', judge('https://news.example/'))).toBe(false);
    expect(isDismissedLink(`${PAGE}#comments`, judge(normalizeUrl(PAGE)))).toBe(false);
  });

  it('サイト別の指定はサブドメインにも当てはめる', () => {
    expect(siteRuleFor('www.youtube.com')?.scope).toContain('ytd-rich-item-renderer');
    expect(siteRuleFor('m.youtube.com')).not.toBeNull();
    expect(siteRuleFor('notyoutube.com')).toBeNull();
  });
});

describe('サイトごとの「隠す」', () => {
  it('既定は薄くするだけで、オンにしたサイトでだけ隠す', async () => {
    const storage = memoryStorage();
    expect(hidesDismissedOn(await loadSettings(storage), 'news.example')).toBe(false);
    await setHideDismissedOn('News.Example', true, storage);
    const settings = await loadSettings(storage);
    expect(hidesDismissedOn(settings, 'news.example')).toBe(true);
    expect(hidesDismissedOn(settings, 'other.example')).toBe(false);
    await setHideDismissedOn('news.example', false, storage);
    expect((await loadSettings(storage)).hideDismissedHosts).toEqual([]);
  });

  it('サイトの切り替えは、ほかの設定を変えない', async () => {
    const storage = memoryStorage();
    await saveSettings({ backupIntervalHours: 72, backupKeep: 3, toolbarOpens: 'popup' }, storage);
    await setHideDismissedOn('news.example', true, storage);
    expect(await loadSettings(storage)).toEqual({
      backupIntervalHours: 72,
      backupKeep: 3,
      toolbarOpens: 'popup',
      visitGapDays: [7, 30, 90],
      hideDismissedHosts: ['news.example'],
    });
  });

  it('設定を持たない古いファイルは既定（どのサイトでも薄くするだけ）で読む', () => {
    expect(sanitizeSettings({ backupIntervalHours: 24 }).hideDismissedHosts).toEqual([]);
    expect(sanitizeSettings({ hideDismissedHosts: [' A.example. ', 'a.example', 3, ''] }).hideDismissedHosts).toEqual(['a.example']);
  });
});

describe('書き出し・読み込み', () => {
  let n = 0;
  let db;
  beforeEach(async () => {
    db = await PagemarkDb.open(`dismissed-${++n}`);
  });
  afterEach(() => db.close());

  it('×の一覧とサイト別の設定を書き出し、読み込みで元どおりに戻す', async () => {
    let { list } = toggleDismissed({}, { url: PAGE, title: '記事' }, 1000);
    ({ list } = toggleDismissed(list, { url: 'https://b.example/x', title: 'B' }, 2000));
    const settings = sanitizeSettings({ hideDismissedHosts: ['news.example'] });
    const { blob } = await exportData(db, { settings, dismissed: list });
    const parsed = parseExport(await blob.text());
    expect(parsed.dismissed).toEqual(list);
    expect(parsed.settings.hideDismissedHosts).toEqual(['news.example']);
    expect(mergeDismissed({}, parsed.dismissed, 'replace')).toEqual(list);
  });

  it('×の一覧が無い古いファイルも読め、読み込みで手元の×に触れない（null を返す）', async () => {
    await db.addBookmark({ url: 'https://a.example/', title: 'A' });
    const { blob } = await exportData(db);
    const old = JSON.parse(await blob.text());
    delete old.dismissed;
    old.version = 2;
    const parsed = parseExport(JSON.stringify(old));
    expect(parsed.dismissed).toBeNull();
    expect(parsed.entries).toHaveLength(1);
    const target = await PagemarkDb.open(`dismissed-target-${n}`);
    await importData(target, parsed, 'replace');
    expect(await target.listBookmarks()).toHaveLength(1);
    target.close();
  });

  it('×の一覧が配列でなければ壊れたファイルとして断る', () => {
    expect(() => parseExport({ format: 'pagemark', version: 3, folders: [], bookmarks: [], dismissed: { a: 1 } })).toThrow(ValidationError);
  });

  it('追加では手元の×を残してファイルの×を足し、置き換えではファイルの×だけにする', () => {
    const mine = toggleDismissed({}, { url: PAGE, title: '手元' }, 1).list;
    const file = parseDismissed([
      { url: PAGE, title: 'ファイル', at: 9 },
      { url: 'https://b.example/', title: 'B', at: 5 },
    ]);
    const added = mergeDismissed(mine, file, 'add');
    expect(dismissedEntry(added, PAGE).title).toBe('手元');
    expect(Object.keys(added)).toHaveLength(2);
    expect(mergeDismissed(mine, file, 'replace')).toEqual(file);
  });
});

describe('content script が読むモジュール', () => {
  it('ほかのモジュールを静的に import しない（use_dynamic_url で読むと相対 import が固定 ID の URL に解決されて拒まれる）', async () => {
    const { readFile } = await import('node:fs/promises');
    const root = new URL('../../extension/', import.meta.url);
    const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
    const files = manifest.web_accessible_resources.flatMap((w) => w.resources).filter((f) => f.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = await readFile(new URL(file, root), 'utf8');
      expect(source, file).not.toMatch(/^\s*import\s[^(]/m);
      expect(source, file).not.toMatch(/^\s*export\s.*\sfrom\s/m);
    }
  });
});
