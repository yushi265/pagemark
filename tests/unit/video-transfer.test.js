import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PagemarkDb } from '../../extension/lib/db.js';
import { exportData, parseExport, importData } from '../../extension/lib/transfer.js';
import { runBackup } from '../../extension/lib/backup.js';
import { videosByBookmark, videoChip, removalPrompt } from '../../extension/lib/video-view.js';

let n = 0;
let src;
let dst;
beforeEach(async () => {
  src = await PagemarkDb.open(`video-transfer-src-${++n}`);
  dst = await PagemarkDb.open(`video-transfer-dst-${n}`);
});
afterEach(() => {
  src.close();
  dst.close();
});

const PAGE = 'https://a.example/watch';

async function addVideo(db, bookmark, patch) {
  const video = await db.addVideo({
    bookmarkId: bookmark.id,
    pageUrl: PAGE,
    sourceUrl: `https://cdn.example/${patch.filename}`,
    kind: 'hls',
    filename: patch.filename,
    headers: { referer: PAGE, origin: 'https://a.example' },
  });
  const next = { ...video, ...patch };
  await db.idb.put('videos', next);
  return next;
}

// ダウンロードフォルダへの保存・選んだフォルダへの保存・失敗・保存の途中の 4 本を持つブックマーク。
async function seedVideos(db) {
  const page = await db.addBookmark({ url: PAGE, title: '動画のページ' });
  const other = await db.addBookmark({ url: 'https://b.example/', title: '動画なし' });
  const toDownloads = await addVideo(db, page, {
    filename: 'one.mp4',
    status: 'done',
    progress: 1,
    downloadId: 42,
    dest: { type: 'downloads', path: '/Users/me/Downloads/pagemark-video/one.mp4' },
    bytes: 1234,
    duration: 12.5,
    width: 640,
    height: 360,
    createdAt: 100,
    updatedAt: 200,
  });
  const toFolder = await addVideo(db, page, { filename: 'two.mp4', status: 'done', progress: 1, dest: { type: 'folder', folder: 'chosen' }, createdAt: 101 });
  const failed = await addVideo(db, page, { filename: 'three.mp4', status: 'failed', error: { reason: 'drm', message: null }, createdAt: 102 });
  const running = await addVideo(db, page, { filename: 'four.mp4', status: 'running', progress: 0.4, createdAt: 103 });
  return { page, other, toDownloads, toFolder, failed, running };
}

async function exported(db) {
  const { blob } = await exportData(db);
  return blob.text();
}

// 書き出したファイルから戻ると期待する記録（このブラウザでしか意味を持たない値は外れ、保存の途中は中断になる）。
function restored({ page, toDownloads, toFolder, failed, running }, owner = page) {
  const at = { bookmarkId: owner.id, pageKey: owner.key, restored: true };
  return [
    { ...toDownloads, ...at, downloadId: null, dest: { type: 'downloads' } },
    { ...toFolder, ...at, downloadId: null },
    { ...failed, ...at, downloadId: null },
    { ...running, ...at, status: 'failed', progress: 0, error: { reason: 'restored' }, downloadId: null },
  ].sort((a, b) => b.createdAt - a.createdAt);
}

describe('動画の記録の書き出し・読み込み', () => {
  it('置き換えで往復すると動画の記録が元どおりになり、保存の途中だったものは失敗として戻る', async () => {
    const s = await seedVideos(src);
    await dst.addBookmark({ url: 'https://old.example/', title: '消える' });
    const result = await importData(dst, parseExport(await exported(src)), 'replace');
    expect(result.videos).toBe(4);
    expect(await dst.listVideosOfBookmark(s.page.id)).toEqual(restored(s));
    expect(await dst.listVideosOfBookmark(s.other.id)).toEqual([]);
  });

  it('書き出しには動画のファイルの中身もダウンロードの ID も端末上のパスも入らない', async () => {
    await seedVideos(src);
    const text = await exported(src);
    expect(text).not.toContain('/Users/me');
    const json = JSON.parse(text);
    const videos = json.bookmarks.find((b) => b.url === PAGE).videos;
    expect(videos.map((v) => v.filename).sort()).toEqual(['four.mp4', 'one.mp4', 'three.mp4', 'two.mp4']);
    for (const v of videos) {
      expect(Object.keys(v)).not.toContain('downloadId');
      expect(Object.keys(v)).not.toContain('bookmarkId');
    }
  });

  it('追加では新しいブックマークにも登録済みのページにも動画の記録を結び付け、2 回読んでも重ならない', async () => {
    const s = await seedVideos(src);
    const mine = await dst.addBookmark({ url: `${PAGE}?ref=mine`, title: '手元の同じページ' });
    const parsed = parseExport(await exported(src));
    const first = await importData(dst, parsed, 'add');
    expect(first).toMatchObject({ added: 1, videos: 4 });
    expect(await dst.listVideosOfBookmark(mine.id)).toEqual(restored(s, mine));
    const again = await importData(dst, parsed, 'add');
    expect(again).toMatchObject({ added: 0, videos: 0 });
    expect(await dst.listVideos()).toHaveLength(4);
  });

  it('手元にある同じ記録は、ファイルの古い状態で上書きしない', async () => {
    const s = await seedVideos(src);
    const json = await exported(src);
    // 書き出した後に手元で保存が終わった。
    await src.idb.put('videos', { ...s.running, status: 'done', progress: 1, dest: { type: 'folder', folder: 'chosen' } });
    await importData(src, parseExport(json), 'replace');
    expect((await src.getVideo(s.running.id)).status).toBe('done');
  });

  it('追加で読んだ後に同じファイルを置き換えで読んでも、動画の記録を見失わない', async () => {
    const s = await seedVideos(src);
    const parsed = parseExport(await exported(src));
    await importData(dst, parsed, 'add');
    await importData(dst, parsed, 'replace');
    expect(await dst.listVideosOfBookmark(s.page.id)).toEqual(restored(s));
  });

  it('前に読み込んだ記録は、新しいファイルの置き換えで新しい状態になる', async () => {
    const s = await seedVideos(src);
    await importData(dst, parseExport(await exported(src)), 'replace');
    await src.idb.put('videos', { ...s.running, status: 'done', progress: 1, dest: { type: 'folder', folder: 'chosen' } });
    await importData(dst, parseExport(await exported(src)), 'replace');
    expect(await dst.getVideo(s.running.id)).toMatchObject({ status: 'done', dest: { type: 'folder', folder: 'chosen' }, error: null });
  });

  it('拡張が付けた長い保存名も、読み込みで切り詰めない', async () => {
    const page = await src.addBookmark({ url: PAGE, title: 'T' });
    const filename = `${'a'.repeat(60)}-${'長'.repeat(80)}-20261128-085143.mp4`;
    await addVideo(src, page, { filename, status: 'done', dest: { type: 'folder', folder: 'chosen' } });
    await importData(dst, parseExport(await exported(src)), 'replace');
    expect((await dst.listVideos())[0].filename).toBe(filename);
  });

  it('定期バックアップのファイルにも動画の記録が入り、そこから戻せる', async () => {
    const s = await seedVideos(src);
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
      createExport: () => exportData(src),
      downloads,
      storage,
      settings: { backupIntervalHours: 24, backupKeep: 7 },
      extensionId: 'EXT',
      downloadTimeoutMs: 10,
    });
    expect(result.ok).toBe(true);
    const json = Buffer.from(saved[0].split(',')[1], 'base64').toString('utf8');
    await importData(dst, parseExport(json), 'replace');
    expect(await dst.listVideosOfBookmark(s.page.id)).toEqual(restored(s));
  });

  it('動画の記録の無い古い版のファイルも読める', async () => {
    const parsed = parseExport({ format: 'pagemark', version: 2, folders: [], tags: [], bookmarks: [{ id: 'x', url: 'https://x.example/', title: 'X' }] });
    const result = await importData(dst, parsed, 'replace');
    expect(result).toMatchObject({ added: 1, videos: 0 });
    expect(await dst.listVideos()).toEqual([]);
    expect(await dst.getVideoFolderHint()).toBeNull();
  });

  it('壊れた動画の記録だけを飛ばし、ブックマークは読む', () => {
    const good = { id: 'v1', pageUrl: PAGE, sourceUrl: 'https://cdn.example/a.m3u8', kind: 'hls', filename: 'a.mp4', status: 'cancelled', createdAt: 1, updatedAt: 1 };
    const parsed = parseExport({
      format: 'pagemark',
      version: 3,
      folders: [],
      bookmarks: [
        {
          id: 'x',
          url: PAGE,
          videos: [
            good,
            { ...good, id: 'v2', sourceUrl: 'javascript:alert(1)' },
            { ...good, id: 'v3', kind: 'webm' },
            { ...good, id: 'v4', status: 'exploded' },
            { ...good, id: 'v5', status: 'constructor' },
            { ...good, id: 'v6', status: ['queued'] },
            { ...good, id: '' },
            { ...good, id: '../x' },
            null,
          ],
        },
      ],
    });
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].videos.map((v) => v.id)).toEqual(['v1']);
  });

  it('保存名のパス区切りや使えない文字は読み込むときに除く', () => {
    const video = { id: 'v1', pageUrl: PAGE, sourceUrl: 'https://cdn.example/a.m3u8', kind: 'hls', filename: '../sub\\a:b.mp4', status: 'done' };
    const parsed = parseExport({ format: 'pagemark', version: 3, folders: [], bookmarks: [{ id: 'x', url: PAGE, videos: [video] }] });
    expect(parsed.entries[0].videos[0].filename).toBe('.. sub a b.mp4');
  });
});

describe('動画の保存先フォルダ', () => {
  it('選んだフォルダは名前だけを書き出し、置き換えで戻すと選び直しを求める', async () => {
    await src.setVideoFolder({ name: 'chosen' });
    const json = await exported(src);
    expect(JSON.parse(json).videoFolder).toEqual({ name: 'chosen' });
    await importData(dst, parseExport(json), 'replace');
    expect(await dst.getVideoFolder()).toBeNull();
    expect(await dst.getVideoFolderHint()).toEqual({ name: 'chosen' });
    // 選び直す前にもう一度書き出しても、フォルダの名前を失わない。
    expect(JSON.parse(await exported(dst)).videoFolder).toEqual({ name: 'chosen' });
  });

  it('フォルダを選び直すか、ダウンロードフォルダのままにすると、選び直しの求めは消える', async () => {
    await src.setVideoFolder({ name: 'chosen' });
    const parsed = parseExport(await exported(src));
    await importData(dst, parsed, 'replace');
    await dst.setVideoFolder({ name: 'again' });
    expect(await dst.getVideoFolderHint()).toBeNull();
    await importData(dst, parsed, 'replace');
    expect(await dst.getVideoFolderHint()).toBeNull();
    await dst.setVideoFolder(null);
    await importData(dst, parsed, 'replace');
    expect(await dst.getVideoFolderHint()).toEqual({ name: 'chosen' });
    await dst.setVideoFolder(null);
    expect(await dst.getVideoFolderHint()).toBeNull();
  });

  it('保存先を選んでいないファイルを置き換えで読むと、前の選び直しの求めは消える', async () => {
    await src.setVideoFolder({ name: 'chosen' });
    await importData(dst, parseExport(await exported(src)), 'replace');
    await src.setVideoFolder(null);
    await importData(dst, parseExport(await exported(src)), 'replace');
    expect(await dst.getVideoFolderHint()).toBeNull();
  });

  it('「ダウンロードフォルダのままにする」は、別の画面で先に選んだフォルダを消さない', async () => {
    await src.setVideoFolder({ name: 'chosen' });
    await importData(dst, parseExport(await exported(src)), 'replace');
    await dst.setVideoFolder({ name: 'again' });
    await dst.dismissVideoFolderHint();
    expect(await dst.getVideoFolder()).toEqual({ name: 'again' });
  });

  it('追加の読み込みでは手元の保存先を変えない', async () => {
    await src.setVideoFolder({ name: 'chosen' });
    await importData(dst, parseExport(await exported(src)), 'add');
    expect(await dst.getVideoFolderHint()).toBeNull();
  });
});

describe('動画の記録を履歴から消す', () => {
  async function backupJson(db) {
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
    return JSON.parse(Buffer.from(saved[0].split(',')[1], 'base64').toString('utf8'));
  }

  const filenamesIn = (json) => json.bookmarks.flatMap((b) => (b.videos ?? []).map((v) => v.filename)).sort();

  it('保存済みと失敗した記録を 1 件ずつ消せ、書き出しにも定期バックアップにも出ない', async () => {
    const s = await seedVideos(src);
    await src.deleteVideo(s.toDownloads.id);
    await src.deleteVideo(s.failed.id);
    expect((await src.listVideosOfBookmark(s.page.id)).map((v) => v.filename)).toEqual(['four.mp4', 'two.mp4']);
    expect(filenamesIn(JSON.parse(await exported(src)))).toEqual(['four.mp4', 'two.mp4']);
    expect(filenamesIn(await backupJson(src))).toEqual(['four.mp4', 'two.mp4']);
  });

  it('保存の途中の記録は、中止するまで消せない', async () => {
    const s = await seedVideos(src);
    await expect(src.deleteVideo(s.running.id)).rejects.toThrow('中止してから');
    expect(await src.getVideo(s.running.id)).toMatchObject({ status: 'running' });
    await src.updateVideo(s.running.id, { status: 'cancelled' });
    await src.deleteVideo(s.running.id);
    expect(await src.getVideo(s.running.id)).toBeUndefined();
  });

  it('最後の記録を消すと、カードの印と「動画あり」の絞り込みからそのブックマークが外れる', async () => {
    const page = await src.addBookmark({ url: PAGE, title: '動画のページ' });
    const only = await addVideo(src, page, { filename: 'one.mp4', status: 'done', duration: 6 });
    const bookmarks = new Map([[page.id, page]]);
    expect(videoChip(videosByBookmark(await src.listVideos(), bookmarks).get(page.id))).toMatchObject({ text: '🎞 0:06' });
    await src.deleteVideo(only.id);
    const after = videosByBookmark(await src.listVideos(), bookmarks);
    expect(after.size).toBe(0);
    expect(videoChip(after.get(page.id))).toBeNull();
  });
});

describe('履歴から消すときの確認', () => {
  const video = { filename: 'clip.mp4' };

  it('終わった記録では、保存した動画のファイルは消えないと伝える', () => {
    expect(removalPrompt(video, false)).toEqual({
      message: '「clip.mp4」を動画の履歴から消します。記録だけを消し、保存した動画のファイルは消えません。',
      ok: '消す',
    });
  });

  it('保存の途中の記録では、中止してから消すと伝える', () => {
    expect(removalPrompt(video, true)).toEqual({
      message: '「clip.mp4」の保存を中止して、動画の履歴から消します。書きかけのファイルは残りません。',
      ok: '中止して消す',
    });
  });
});
