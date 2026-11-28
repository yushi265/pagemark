import { readFile } from 'node:fs/promises';
import { Input, ALL_FORMATS, BufferSource } from 'mediabunny';
import { join } from 'node:path';
import { test, expect, openWindowWith, openSidePanel, listBookmarks, openList, SCREENSHOT_DIR } from './support/fixtures.js';

// 保存した mp4 を Mediabunny で読み直し、最高画質（640×360）の映像と音声が入っているかを見る。
async function describeMp4(bytes) {
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) });
  const video = await input.getPrimaryVideoTrack();
  const audio = await input.getPrimaryAudioTrack();
  return {
    format: (await input.getFormat()).name,
    width: video?.displayWidth,
    height: video?.displayHeight,
    audio: Boolean(audio),
    duration: await input.computeDuration(),
  };
}

async function videosInDb(extPage) {
  return extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const list = await db.listVideos();
    db.close();
    return list;
  });
}

async function mediaOf(sw, tabId) {
  return sw.evaluate(async (id) => (await globalThis.pagemark.getPageState(id)).media ?? [], tabId);
}

async function badgeOf(sw, tabId) {
  return sw.evaluate(async (id) => ({ text: await chrome.action.getBadgeText({ tabId: id }), title: await chrome.action.getTitle({ tabId: id }) }), tabId);
}

test('AES-128 で暗号化され Referer を確かめる HLS を見つけ、サイドパネルから最高画質の mp4 としてダウンロードフォルダに保存できる', async ({ context, sw, extensionId, extPage, server }) => {
  await sw.evaluate(() => {
    const original = chrome.downloads.download.bind(chrome.downloads);
    globalThis.__requestedDownloads = [];
    chrome.downloads.download = (opts) => {
      globalThis.__requestedDownloads.push(opts);
      return original(opts);
    };
  });
  const url = `${server.origin}/watch/enc+ref`;
  const { windowId, tabIds } = await openWindowWith(sw, [url]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const [item] = await mediaOf(sw, tabIds[0]);
  // 画質ごとのプレイリストも読み込まれているが、マスターにまとめて 1 本として扱う。
  expect(item).toMatchObject({ kind: 'hls', width: 640, height: 360 });
  expect((await badgeOf(sw, tabIds[0])).text).toBe('▶');
  expect((await badgeOf(sw, tabIds[0])).title).toContain('動画が 1 本見つかりました');

  const panel = await openSidePanel(context, sw, extensionId, windowId);
  // どのタブを開いていても、保存できる動画があることが『動画』タブの印で分かる。
  await expect(panel.locator('#tab-page')).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('#video-mark')).toHaveText('▶ 1');
  await panel.locator('#tab-videos').click();
  await expect(panel.locator('#detected .detected-row')).toHaveCount(1);
  await expect(panel.locator('#detected .detected-row')).toContainText('640×360');
  await expect(panel.locator('#video-dest')).toContainText('pagemark-video');
  await panel.locator('#detected button', { hasText: '保存' }).click();
  await expect(panel.locator('#video-notice')).toHaveText('ページを登録して、動画の保存を始めました。');
  await expect(panel.locator('#saved-videos .video-row .video-status')).toContainText('保存済み', { timeout: 60_000 });
  await panel.screenshot({ path: join(SCREENSHOT_DIR, 'sidepanel-video.png') });

  const [bookmark] = await listBookmarks(extPage);
  expect(bookmark.url).toBe(url);
  const [video] = await videosInDb(extPage);
  expect(video).toMatchObject({ bookmarkId: bookmark.id, status: 'done', kind: 'hls', width: 640, height: 360, dest: { type: 'downloads' } });
  const [download] = await sw.evaluate((id) => chrome.downloads.search({ id }), video.downloadId);
  expect(download.state).toBe('complete');
  // Playwright はダウンロードを自前の一時フォルダへ GUID 名で保存するため、保存先は依頼した filename で確かめる。
  const [requested] = await sw.evaluate(() => globalThis.__requestedDownloads);
  expect(requested).toMatchObject({ filename: expect.stringMatching(/^pagemark-video\/127\.0\.0\.1-loaded enc\+ref-\d{8}-\d{6}\.mp4$/), saveAs: false, conflictAction: 'uniquify' });
  expect(requested.url).toMatch(/^blob:chrome-extension:/);
  expect(video.dest.path).toBe(download.filename);
  const mp4 = await describeMp4(await readFile(download.filename));
  expect(mp4).toMatchObject({ width: 640, height: 360, audio: true });
  expect(mp4.duration).toBeGreaterThan(5.5);

  // セグメントと鍵の取得に、ページが送っていた Referer と Cookie が付いている。
  const fromExtension = server.state.videoRequests.filter((r) => /segment-3-|key\.bin/.test(r.path));
  expect(fromExtension.length).toBeGreaterThan(0);
  for (const r of fromExtension) expect(r.referer).toBe(url);
  expect(fromExtension.every((r) => r.cookie === 'session=watch')).toBe(true);
  // 一時ファイルは片付き、仕事が終わった offscreen document は閉じている。
  await expect.poll(() => sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length)).toBe(0);

  const list = await openList(context, extensionId);
  await expect(list.locator('.card .video-chip')).toHaveText(/0:06/);
});

test('DRM 付きとライブ配信の HLS は、理由を出して保存させない', async ({ context, sw, extensionId, server }) => {
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/drm`, `${server.origin}/watch/live`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.reason), { timeout: 15_000 }).toEqual(['drm']);
  await expect.poll(async () => (await mediaOf(sw, tabIds[1])).map((m) => m.reason), { timeout: 15_000 }).toEqual(['live']);
  expect((await badgeOf(sw, tabIds[0])).text).toBe('');
  expect((await badgeOf(sw, tabIds[0])).title).toContain('このページの動画は保存できません');

  await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabIds[0]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-videos').click();
  await expect(panel.locator('#detected .detected-row')).toHaveText(/著作権保護（DRM）付きの動画は保存できません/);
  // 保存できない動画だけなら、ツールバーのバッジと同じく ▶ の印は付けない。
  await expect(panel.locator('#video-mark')).toBeHidden();
  await expect(panel.locator('#detected button')).toHaveCount(0);
  await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabIds[1]);
  await expect(panel.locator('#detected .detected-row')).toHaveText(/ライブ配信の保存にはまだ対応していません/);
  await expect(panel.locator('#detected button')).toHaveCount(0);

  // 画面を通さずに頼まれても、Service Worker が断る。
  const [item] = await mediaOf(sw, tabIds[1]);
  const error = await sw.evaluate(
    ({ tabId, mediaId }) => globalThis.pagemark.videos.save({ tabId, mediaId }).then(() => null, (e) => e.message),
    { tabId: tabIds[1], mediaId: item.id },
  );
  expect(error).toBe('ライブ配信の保存にはまだ対応していません');
});

test('サイドパネル：別のタブにいる間に保存できる動画が見つかると『動画』タブに新着の点が付き、開くと消え、ページが変わって見つかるとまた付く', async ({ context, sw, extensionId, server }) => {
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  const mark = panel.locator('#video-mark');

  await expect(panel.locator('#tab-page')).toHaveAttribute('aria-selected', 'true');
  await expect(mark).toHaveText('▶ 1');
  await expect(mark).toHaveClass(/\bunseen\b/);
  await expect(panel.locator('#tab-videos')).toHaveAttribute('title', /新しく見つかりました/);
  await panel.locator('#tab-bookmarks').click();
  await expect(mark).toHaveClass(/\bunseen\b/);

  await panel.locator('#tab-videos').click();
  await expect(mark).not.toHaveClass(/\bunseen\b/);
  // 一度見た動画は、別のタブへ戻っても新着に戻らない。
  await panel.locator('#tab-page').click();
  await expect(mark).toHaveText('▶ 1');
  await expect(mark).not.toHaveClass(/\bunseen\b/);

  // 保存できない動画しかないページでは、点も ▶ の印も付けない。
  await sw.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: tabIds[0], url: `${server.origin}/watch/drm` });
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.reason), { timeout: 15_000 }).toEqual(['drm']);
  await expect(mark).toBeHidden();
  await expect(mark).not.toHaveClass(/\bunseen\b/);

  await sw.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: tabIds[0], url: `${server.origin}/watch/enc` });
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  await expect(mark).toHaveText('▶ 1');
  await expect(mark).toHaveClass(/\bunseen\b/);
  await panel.locator('#tabs').screenshot({ path: join(SCREENSHOT_DIR, 'sidepanel-video-unseen.png') });

  // 『動画』タブを開いたまま見つかった動画は、その場で見えているので点を付けない。
  await panel.locator('#tab-videos').click();
  await expect(mark).not.toHaveClass(/\bunseen\b/);
  await sw.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: tabIds[0], url: `${server.origin}/watch/mp4` });
  await expect(panel.locator('#detected .detected-row')).toHaveCount(1, { timeout: 15_000 });
  await expect(mark).toHaveText('▶ 1');
  await expect(mark).not.toHaveClass(/\bunseen\b/);
});

test('選んだフォルダへ mp4 の直リンクを保存でき、同じ名前があれば別の名前にする', async ({ context, sw, extensionId, extPage, server }) => {
  // 本物のフォルダ選択ダイアログは自動操作できないので、OPFS のフォルダを「選んだフォルダ」として置く。
  await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const root = await navigator.storage.getDirectory();
    await db.setVideoFolder(await root.getDirectoryHandle('chosen', { create: true }));
    db.close();
  });
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => `${m.kind}:${m.status}`), { timeout: 15_000 }).toEqual(['mp4:ok']);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-videos').click();
  await expect(panel.locator('#video-dest')).toContainText('保存先: chosen');
  const fixture = await readFile(new URL('./fixtures/video/clip.mp4', import.meta.url));
  // これから 20 秒の間に保存したときと同じ名前のファイルを、利用者のファイルとして先に置いておく。上書きせず別の名前にすることを確かめる。
  const pageUrl = `${server.origin}/watch/mp4`;
  const mine = await extPage.evaluate(async (url) => {
    const { videoFileName } = await import('/lib/media-policy.js');
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('chosen');
    const names = [];
    for (let i = 0; i < 20; i++) {
      const name = videoFileName({ pageUrl: url, title: 'mp4 の動画', at: Date.now() + i * 1000 });
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write('mine');
      await w.close();
      names.push(name);
    }
    return names;
  }, pageUrl);

  // 保存し終わった動画は、同じページでもう一度保存できる。
  for (let i = 1; i <= 2; i++) {
    await panel.locator('#detected button', { hasText: '保存' }).click();
    await expect(panel.locator('#saved-videos .video-row')).toHaveCount(i);
    await expect(panel.locator('#saved-videos .video-status').first()).toContainText('保存済み（フォルダ「chosen」）', { timeout: 30_000 });
  }
  const videos = (await videosInDb(extPage)).sort((a, b) => a.createdAt - b.createdAt);
  expect(videos.map((v) => v.status)).toEqual(['done', 'done']);
  expect(videos[0]).toMatchObject({ kind: 'mp4', width: 320, height: 180, bytes: fixture.length, dest: { type: 'folder', folder: 'chosen' } });
  expect(videos[0].filename).toMatch(/ \(2\)\.mp4$/);
  expect(mine).toContain(videos[0].filename.replace(' (2).mp4', '.mp4'));
  const files = await extPage.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('chosen');
    const out = {};
    for await (const [name, handle] of dir.entries()) out[name] = (await handle.getFile()).size;
    return out;
  });
  expect(files).toEqual({
    ...Object.fromEntries(mine.map((n) => [n, 4])),
    [videos[0].filename]: fixture.length,
    [videos[1].filename]: fixture.length,
  });
});

test('保存を中止すると書きかけのファイルを残さず、止まって残った保存は「中断」にしてやり直せる', async ({ context, sw, extensionId, extPage, server }) => {
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/slow`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-videos').click();
  await panel.locator('#detected button', { hasText: '保存' }).click();
  await expect(panel.locator('#saved-videos progress')).toHaveCount(1, { timeout: 15_000 });
  await panel.locator('#saved-videos button', { hasText: '中止' }).click();
  await expect(panel.locator('#saved-videos .video-status')).toHaveText('中止しました');
  await expect.poll(() => sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length)).toBe(0);
  expect(await sw.evaluate(() => chrome.downloads.search({}))).toEqual([]);

  // offscreen document が途中で閉じられた（ブラウザの終了などの）後に Service Worker が起きた場合を再現する。
  await panel.locator('#saved-videos button', { hasText: 'やり直す' }).click();
  await expect.poll(async () => (await videosInDb(extPage))[0].progress, { timeout: 15_000 }).toBeGreaterThan(0);
  await sw.evaluate(() => chrome.offscreen.closeDocument());
  await sw.evaluate(() => globalThis.pagemark.videos.pump());
  await expect(panel.locator('#saved-videos .video-status')).toHaveText('保存できませんでした: 保存の途中でブラウザか拡張が止まりました');
  const [video] = await videosInDb(extPage);
  expect(video.status).toBe('failed');
});

async function chooseOpfsFolder(extPage, name = 'chosen') {
  await extPage.evaluate(async (dirName) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const root = await navigator.storage.getDirectory();
    await db.setVideoFolder(await root.getDirectoryHandle(dirName, { create: true }));
    db.close();
  }, name);
}

async function opfsFiles(extPage, name = 'chosen') {
  return extPage.evaluate(async (dirName) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(dirName);
    const out = [];
    for await (const [file] of dir.entries()) out.push(file);
    return out.sort();
  }, name);
}

async function saveFirstMedia(sw, tabId) {
  return sw.evaluate(async (id) => {
    const { media } = await globalThis.pagemark.getPageState(id);
    return (await globalThis.pagemark.videos.save({ tabId: id, mediaId: media[0].id })).video.id;
  }, tabId);
}

test('一覧：動画を保存したカードに印が出て「動画あり」で絞り込め、履歴から消したりブックマークを消したりしてもファイルは残る', async ({ context, sw, extensionId, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4`, `${server.origin}/article/動画なし`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  await sw.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id);
    await globalThis.pagemark.onCommand('register-page', tab);
  }, tabIds[1]);
  await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['done']);

  const page = await openList(context, extensionId);
  await expect(page.locator('.card')).toHaveCount(2);
  const videoCard = page.locator('.card', { hasText: 'mp4 の動画' });
  await expect(videoCard.locator('.video-chip')).toHaveText('🎞 0:06');
  await expect(page.locator('.card', { hasText: '動画なし' }).locator('.video-chip')).toBeHidden();
  await expect(page.locator('#video-count')).toHaveText('1');
  await page.screenshot({ path: join(SCREENSHOT_DIR, 'list-video.png') });
  await page.locator('#video-filter').click();
  await expect(page.locator('.card')).toHaveCount(1);
  await expect(page.locator('#status')).toHaveText('1 件（動画あり）');

  await videoCard.locator('[data-action="edit"]').click();
  await expect(page.locator('#edit-videos .video-row')).toHaveCount(1);
  await expect(page.locator('#edit-videos .video-status')).toContainText('保存済み（フォルダ「chosen」） · 320×180 · 0:06');
  // 編集ダイアログの上に確認を重ねて出し、やめれば何も消さない。
  await page.locator('#edit-videos button', { hasText: '履歴から消す' }).click();
  const confirm = page.locator('dialog.video-confirm');
  await expect(confirm).toContainText('保存した動画のファイルは消えません');
  await confirm.locator('button', { hasText: 'やめる' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.locator('#edit-dialog')).toBeVisible();
  await expect(page.locator('#edit-videos .video-row')).toHaveCount(1);
  await page.locator('#edit-videos button', { hasText: '履歴から消す' }).click();
  await confirm.locator('button', { hasText: '消す' }).click();
  await expect(page.locator('#edit-videos-field')).toBeHidden();
  await expect(page.locator('#video-count')).toHaveText('0');
  await page.locator('#edit-cancel').click();
  await expect(page.locator('.card')).toHaveCount(0);
  await expect(page.locator('#empty')).toHaveText('動画を保存したブックマークはありません');
  await page.locator('#video-filter').click();
  await expect(videoCard.locator('.video-chip')).toBeHidden();
  expect(await videosInDb(extPage)).toEqual([]);
  const [file] = await opfsFiles(extPage);
  expect(file).toMatch(/\.mp4$/);

  // ブックマークを消すと動画の記録も外れるが、保存したファイルは消さない。
  await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['done']);
  await videoCard.locator('[data-action="edit"]').click();
  await page.locator('#edit-delete').click();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('.card')).toHaveCount(1);
  expect(await videosInDb(extPage)).toEqual([]);
  expect(await opfsFiles(extPage)).toHaveLength(2);
});

// 許可の状態は自動操作では変えられないので、ページの中の queryPermission を「許可が切れた」答えに差し替える。
// requestPermission は確認ダイアログで「許可」を押したことにする。offscreen document は本物の許可（OPFS なので常に許可）のまま。
function expirePermission() {
  const proto = FileSystemHandle.prototype;
  const query = proto.queryPermission;
  globalThis.__expired = true;
  proto.queryPermission = function (opts) {
    return globalThis.__expired ? Promise.resolve('prompt') : query.call(this, opts);
  };
  proto.requestPermission = async function () {
    globalThis.__expired = false;
    return 'granted';
  };
}

test('サイドパネルの「動画」タブで保存済み・失敗した記録を 1 件ずつ履歴から消せ、保存したファイルは残り一覧の印と件数も変わる', async ({ context, sw, extensionId, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  // サイドパネルは開いているタブを映すので、一覧は動画のページとは別のウィンドウに先に開いておく。
  const list = await openList(context, extensionId);
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['done']);
  const failedId = await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status).sort(), { timeout: 30_000 }).toEqual(['done', 'done']);
  await extPage.evaluate(async (id) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    await db.idb.put('videos', { ...(await db.getVideo(id)), status: 'failed', error: { reason: 'drm' } });
    db.close();
  }, failedId);
  expect(await opfsFiles(extPage)).toHaveLength(2);

  await list.reload();
  await expect(list.locator('#video-count')).toHaveText('1');
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-videos').click();
  const rows = panel.locator('#saved-videos .video-row');
  await expect(rows).toHaveCount(2);

  const failedRow = panel.locator(`#saved-videos [data-video-id="${failedId}"]`);
  await failedRow.locator('button', { hasText: '履歴から消す' }).click();
  const confirm = panel.locator('dialog.video-confirm');
  await expect(confirm).toContainText('記録だけを消し、保存した動画のファイルは消えません。');
  await panel.screenshot({ path: join(SCREENSHOT_DIR, 'sidepanel-video-remove.png') });
  await confirm.locator('button', { hasText: '消す' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.locator('.video-status')).toContainText('保存済み');
  // 一覧のカードには、残った保存済みの 1 本だけが出る。
  await expect(list.locator('.card .video-chip')).toHaveText('🎞 0:06');

  await rows.locator('button', { hasText: '履歴から消す' }).click();
  await confirm.locator('button', { hasText: '消す' }).click();
  await expect(rows).toHaveCount(0);
  await expect(panel.locator('#saved-empty')).toBeVisible();
  await expect(list.locator('#video-count')).toHaveText('0');
  await expect(list.locator('.card .video-chip')).toBeHidden();
  expect(await videosInDb(extPage)).toEqual([]);
  expect(await opfsFiles(extPage)).toHaveLength(2);

  // 消した記録は書き出しにも入らない。
  const exported = await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const { exportData } = await import('/lib/transfer.js');
    const db = await PagemarkDb.open();
    const { blob } = await exportData(db);
    db.close();
    return JSON.parse(await blob.text());
  });
  expect(exported.bookmarks).toHaveLength(1);
  expect(exported.bookmarks[0].videos ?? []).toEqual([]);
});

test('保存中の動画は「中止して消す」で中止してから履歴から消え、書きかけのファイルを残さない', async ({ context, sw, extensionId, extPage, server }) => {
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/slow`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-videos').click();
  await panel.locator('#detected button', { hasText: '保存' }).click();
  await expect(panel.locator('#saved-videos progress')).toHaveCount(1, { timeout: 15_000 });

  await panel.locator('#saved-videos button', { hasText: '履歴から消す' }).click();
  const confirm = panel.locator('dialog.video-confirm');
  await expect(confirm).toContainText('保存を中止して、動画の履歴から消します。');
  // やめれば保存は続く。
  await confirm.locator('button', { hasText: 'やめる' }).click();
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status)).toEqual(['running']);

  await panel.locator('#saved-videos button', { hasText: '履歴から消す' }).click();
  await confirm.locator('button', { hasText: '中止して消す' }).click();
  await expect(panel.locator('#saved-videos .video-row')).toHaveCount(0);
  await expect(panel.locator('#saved-empty')).toBeVisible();
  expect(await videosInDb(extPage)).toEqual([]);
  await expect.poll(() => sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length)).toBe(0);
  expect(await sw.evaluate(() => chrome.downloads.search({}))).toEqual([]);
});

test('確認の後に別の画面で保存が始まっていたら、中止に同意していないので消さない', async ({ sw, extPage, server }) => {
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/slow`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const id = await saveFirstMedia(sw, tabIds[0]);
  const error = await sw.evaluate((vid) => globalThis.pagemark.videos.remove(vid).then(() => null, (e) => e.message), id);
  expect(error).toBe('保存が始まっていたので消しませんでした。中止してから消してください');
  expect((await videosInDb(extPage)).map((v) => v.id)).toEqual([id]);
  await sw.evaluate((vid) => globalThis.pagemark.videos.cancel(vid), id);
});

// 一度保存した記録を、許可が切れていたために止まった保存（offscreen が「許可が要る」と答えたとき）の状態に書き換え、開いている画面に知らせる。
async function makeWaiting(extPage, videoId) {
  await extPage.evaluate(async (id) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const v = await db.getVideo(id);
    await db.idb.put('videos', { ...v, status: 'waiting', error: { reason: 'permission' }, dest: null, progress: 0 });
    db.close();
    await chrome.runtime.sendMessage({ type: 'videosChanged' }).catch(() => {});
  }, videoId);
}

test('保存先フォルダの許可が切れただけでは知らせず、許可を待つ保存ができたら一覧とサイドパネルで知らせ、ボタン 1 つで許可を出し直すと待っていた保存が進む', async ({ context, sw, extensionId, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const id = await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage))[0].status, { timeout: 30_000 }).toBe('done');

  const panel = await openSidePanel(context, sw, extensionId, windowId);
  const list = await openList(context, extensionId);
  for (const page of [panel, list]) await page.evaluate(expirePermission);
  // Chrome はパネルや一覧を閉じるたびに許可を「確認する」に戻すが、保存の途中でなければ、次に保存するときに確かめれば足りる。
  await list.evaluate(() => globalThis.pagemarkList.reloadData());
  await extPage.evaluate(() => chrome.runtime.sendMessage({ type: 'videosChanged' }).catch(() => {}));
  await expect(list.locator('.card .video-chip')).toHaveText('🎞 0:06');
  await expect(list.locator('#video-permission')).toBeHidden();
  await expect(panel.locator('#video-permission')).toBeHidden();

  await makeWaiting(extPage, id);
  await expect(list.locator('#video-permission')).toContainText('保存先フォルダ「chosen」への書き込みの許可を待っている動画が 1 本あります。');
  await expect(list.locator('.card .video-chip')).toHaveText('🎞 許可待ち');
  // 一覧は同じウィンドウのタブとして開くので、パネルが追う動画のタブを前に戻す。
  await sw.evaluate((tabId) => chrome.tabs.update(tabId, { active: true }), tabIds[0]);
  // 知らせは『動画』タブに移らなくても、どのタブの上にも出る。
  await expect(panel.locator('#panel-page')).toBeVisible();
  await expect(panel.locator('#video-permission')).toBeVisible();
  await panel.locator('#tab-bookmarks').click();
  await expect(panel.locator('#video-permission')).toBeVisible();
  await panel.locator('#tab-videos').click();
  await expect(panel.locator('#saved-videos .video-status')).toHaveText('保存先フォルダの許可を待っています');

  await panel.locator('#video-permission button', { hasText: '許可する' }).click();
  await expect(panel.locator('#video-permission')).toBeHidden();
  await expect(list.locator('#video-permission')).toBeHidden();
  await expect(panel.locator('#saved-videos .video-status')).toContainText('保存済み（フォルダ「chosen」）', { timeout: 30_000 });
  expect(await opfsFiles(extPage)).toHaveLength(2);
});

// 許可しないと答えた後や、確認ダイアログを出せない画面（Chrome 142 以前のサイドパネル）では、『許可する』を押しても許可が出ない。
function denyPermission() {
  const proto = FileSystemHandle.prototype;
  const query = proto.queryPermission;
  const request = proto.requestPermission;
  proto.queryPermission = function (opts) {
    return this.name === 'chosen' ? Promise.resolve('denied') : query.call(this, opts);
  };
  proto.requestPermission = function (opts) {
    return this.name === 'chosen' ? Promise.resolve('denied') : request.call(this, opts);
  };
}

test('保存先フォルダの許可が出せなくても、知らせの「フォルダを選び直す」で別のフォルダに保存を続けられ、フォルダを選べないブラウザでは選び直しを出さない', async ({ context, sw, extensionId, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const id = await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage))[0].status, { timeout: 30_000 }).toBe('done');

  const panel = await openSidePanel(context, sw, extensionId, windowId);
  const list = await openList(context, extensionId);
  await panel.evaluate(() => {
    // Brave は既定で File System Access API を切っているので、フォルダを選ぶ関数が無い。
    delete window.showDirectoryPicker;
  });
  for (const page of [panel, list]) await page.evaluate(denyPermission);
  await makeWaiting(extPage, id);

  const banner = list.locator('#video-permission');
  await expect(banner).toContainText('保存先フォルダ「chosen」への書き込みの許可を待っている動画が 1 本あります。');
  await banner.locator('button', { hasText: '許可する' }).click();
  await expect(banner).toBeVisible();

  await expect(panel.locator('#video-permission')).toContainText('このブラウザではフォルダを選び直せないので、許可できないときは一覧の「設定」で保存先をダウンロードフォルダに戻してください。');
  await expect(panel.locator('#video-permission button', { hasText: 'フォルダを選び直す' })).toHaveCount(0);

  await list.evaluate(() => {
    window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('again', { create: true });
  });
  await banner.locator('button', { hasText: 'フォルダを選び直す' }).click();
  await expect(banner).toBeHidden();
  await expect(panel.locator('#video-permission')).toBeHidden();
  await expect.poll(async () => (await videosInDb(extPage))[0], { timeout: 30_000 }).toMatchObject({ status: 'done', dest: { type: 'folder', folder: 'again' } });
  expect(await opfsFiles(extPage, 'again')).toHaveLength(1);
});

test('続けて頼んだ保存は前の保存の後に順に進み、帯域が同じ画質では確かめた画質（大きいほう）を保存する', async ({ sw, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/tie`, `${server.origin}/watch/mp4`]);
  for (const id of tabIds) await expect.poll(async () => (await mediaOf(sw, id)).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  expect((await mediaOf(sw, tabIds[0]))[0]).toMatchObject({ width: 640, height: 360 });
  await saveFirstMedia(sw, tabIds[0]);
  await saveFirstMedia(sw, tabIds[1]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => `${v.kind}:${v.status}`).sort(), { timeout: 30_000 }).toEqual(['hls:done', 'mp4:done']);
  const hls = (await videosInDb(extPage)).find((v) => v.kind === 'hls');
  expect(hls).toMatchObject({ width: 640, height: 360 });
});

for (const [mode, what] of [
  ['html', 'ログイン画面などの HTML'],
  ['ts', '拡張子だけ .mp4 の別形式の動画'],
]) {
  test(`mp4 の直リンクが${what}を返したら、保存済みにせずファイルも残さない`, async ({ sw, extPage, server }) => {
    await chooseOpfsFolder(extPage);
    const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4+${mode}`]);
    await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.kind), { timeout: 15_000 }).toEqual(['mp4']);
    await saveFirstMedia(sw, tabIds[0]);
    await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['failed']);
    expect((await videosInDb(extPage))[0].error.message).toBe('取得した中身が動画（mp4）ではありませんでした');
    expect(await opfsFiles(extPage)).toEqual([]);
  });
}

test('RESOLUTION の無いマスタープレイリストも保存でき、同じ URL を再読み込みすると前の文書で見つけた動画を外す', async ({ sw, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/nores`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const [before] = await mediaOf(sw, tabIds[0]);
  await sw.evaluate((id) => chrome.tabs.reload(id), tabIds[0]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.id), { timeout: 15_000 }).not.toContain(before.id);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['done']);
  expect((await videosInDb(extPage))[0]).toMatchObject({ width: 640, height: 360 });
});

test('動画を保存している途中のブックマークとそのフォルダは消せない', async ({ sw, extPage, server }) => {
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/slow`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const id = await saveFirstMedia(sw, tabIds[0]);
  const errors = await extPage.evaluate(async (videoId) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const video = await db.getVideo(videoId);
    const folder = await db.createFolder({ name: '動画' });
    await db.updateBookmark(video.bookmarkId, { folderId: folder.id });
    const out = [];
    for (const run of [() => db.deleteBookmark(video.bookmarkId), () => db.deleteFolder(folder.id)]) out.push(await run().then(() => 'deleted', (e) => e.name));
    db.close();
    return out;
  }, id);
  expect(errors).toEqual(['VideoBusyError', 'VideoBusyError']);
  expect(await listBookmarks(extPage)).toHaveLength(1);
  await sw.evaluate((videoId) => globalThis.pagemark.videos.cancel(videoId), id);
});

test('公開のページの動画を保存する間は、拡張から LAN 内への要求をブラウザの規則で止める', async ({ sw, server }) => {
  const result = await sw.evaluate(async (url) => {
    const tryFetch = () => fetch(url).then(() => 'ok', () => 'blocked');
    await globalThis.pagemark.videos.setLanBlock(true);
    // 転送の各段もこの規則を通るが、テストサーバーは公開のホストを用意できないので、直接の要求で確かめる。
    const direct = await tryFetch();
    await globalThis.pagemark.videos.setLanBlock(false);
    const after = await tryFetch();
    return { direct, after };
  }, `${server.origin}/status/301`);
  expect(result).toEqual({ direct: 'blocked', after: 'ok' });
});

test('保存前の確認に失敗しても、後ろに並んだ保存待ちはそのまま進む', async ({ sw, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  // 見つけた後で取れなくなった動画（署名付き URL の期限切れなど）と、取れる動画を順に並べる。
  await extPage.evaluate(async (origin) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const bookmark = await db.addBookmark({ url: `${origin}/watch/mp4`, title: '動画' });
    const add = (sourceUrl, kind, filename) =>
      db.addVideo({ bookmarkId: bookmark.id, pageUrl: `${origin}/watch/mp4`, sourceUrl, kind, filename });
    const gone = await add(`${origin}/media/plain/gone.m3u8`, 'hls', 'gone.mp4');
    const clip = await add(`${origin}/media/plain/clip.mp4`, 'mp4', 'clip.mp4');
    await db.idb.put('videos', { ...clip, createdAt: gone.createdAt + 1 });
    db.close();
  }, server.origin);
  await sw.evaluate(() => globalThis.pagemark.videos.pump());
  await expect
    .poll(async () => Object.fromEntries((await videosInDb(extPage)).map((v) => [v.filename, v.status])), { timeout: 30_000 })
    .toEqual({ 'gone.mp4': 'failed', 'clip.mp4': 'done' });
});

test('書き出したファイルから別のブラウザに戻すと動画の記録が元どおりになり、保存先フォルダは選び直しを求める', async ({ context, sw, extensionId, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/mp4`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['done']);
  const [saved] = await videosInDb(extPage);

  const list = await openList(context, extensionId);
  const [download] = await Promise.all([list.waitForEvent('download'), list.locator('#export').click()]);
  const path = await download.path();
  expect(JSON.parse(await readFile(path, 'utf8')).videoFolder).toEqual({ name: 'chosen' });

  // 別のブラウザ（動画の記録も保存先フォルダの許可も無い）を再現する。
  await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    await db.idb.clear('videos');
    await db.setVideoFolder(null);
    db.close();
  });
  await list.locator('#import-file').setInputFiles(path);
  await list.locator('#import-dialog input[value="replace"]').check();
  await list.locator('#import-dialog button[value="ok"]').click();
  await list.locator('#confirm-ok').click();
  await expect(list.locator('#status')).toContainText('1 件を読み込みました（動画の記録 1 件も戻しました）');
  expect(await videosInDb(extPage)).toEqual([{ ...saved, downloadId: null, restored: true }]);
  await expect(list.locator('.card .video-chip')).toHaveText(/^🎞/);
  await expect(list.locator('#video-permission')).toContainText('復元したデータでは動画の保存先がフォルダ「chosen」でした。');
  // フォルダを選べないブラウザ（Brave の既定）では、選ぶボタンの代わりにダウンロードフォルダに保存することを伝える。
  await list.evaluate(() => {
    delete window.showDirectoryPicker;
    return globalThis.pagemarkList.reloadData();
  });
  await expect(list.locator('#video-permission')).toContainText(`このブラウザではフォルダを選べないので、ダウンロード\\pagemark-video に保存します。`);
  await expect(list.locator('#video-permission button', { hasText: 'フォルダを選ぶ' })).toHaveCount(0);

  await list.evaluate(() => {
    window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('again', { create: true });
    return globalThis.pagemarkList.reloadData();
  });
  await list.locator('#video-permission button', { hasText: 'フォルダを選ぶ' }).click();
  await expect(list.locator('#video-permission')).toBeHidden();
  expect(await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const out = { folder: (await db.getVideoFolder())?.name, hint: await db.getVideoFolderHint() };
    db.close();
    return out;
  })).toEqual({ folder: 'again', hint: null });
});

test('読み込んだ動画の記録はファイルの中身だけではやり直せず、動画の取得先に要求を送らない', async ({ sw, extPage, server }) => {
  await extPage.evaluate(async (origin) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const { parseExport, importData } = await import('/lib/transfer.js');
    const db = await PagemarkDb.open();
    const video = { id: 'v1', pageUrl: `${origin}/watch/mp4`, sourceUrl: `${origin}/media/plain/clip.mp4`, kind: 'mp4', filename: 'clip.mp4', status: 'failed' };
    const file = { format: 'pagemark', version: 3, folders: [], bookmarks: [{ id: 'b1', url: `${origin}/watch/mp4`, title: '動画', videos: [video] }] };
    await importData(db, parseExport(file), 'replace');
    db.close();
  }, server.origin);
  const before = server.state.videoRequests.length;
  const error = await sw.evaluate(() => globalThis.pagemark.videos.retry('v1').then(() => null, (e) => e.message));
  expect(error).toBe('この記録はやり直せません');
  expect((await videosInDb(extPage)).map((v) => v.status)).toEqual(['failed']);
  expect(server.state.videoRequests).toHaveLength(before);
  const buttons = await extPage.evaluate(async () => {
    const { videoRow } = await import('/lib/video-view.js');
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const [video] = await db.listVideos();
    db.close();
    return [...videoRow(video).querySelectorAll('button')].map((b) => b.textContent);
  });
  expect(buttons).toEqual(['履歴から消す']);
});
