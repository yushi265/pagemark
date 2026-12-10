import { test, expect, openWindowWith } from './support/fixtures.js';
import { describeMp4, videosInDb, mediaOf, chooseOpfsFolder, opfsFileBytes, saveFirstMedia } from './support/video.js';

// HLS の配り方・読み込み方が違っても、見つけて最高画質（640×360）と音声の入った mp4 に保存できる。
for (const [path, what] of [
  ['/watch/fmp4+ref', 'セグメントが fMP4（CMAF、EXT-X-MAP の初期化セグメント付き）'],
  ['/watch/noext', 'プレイリストの URL に .m3u8 が付かない'],
  ['/watch/noext+text', 'プレイリストの URL に .m3u8 が付かず、text/plain で返ってくる'],
  ['/watch/sw+ref', 'ページの Service Worker を通して読み込む'],
  ['/embed/ref', '別オリジンの iframe の中の再生画面が読み込む'],
  ['/embed/sw+ref', '別オリジンの iframe の中の再生画面が、その Service Worker を通して読み込む'],
  ['/watch/orig', 'CDN が知らないオリジン（拡張）からの要求を断る'],
  ['/watch/partial', 'Range の要求にはプレイリストの途中までしか返さない'],
  ['/watch/messy', 'プレイリストの行の書き方が乱れた（BOM・CRLF や CR だけの改行・間のコメントやタグ）'],
]) {
  test(`${what} HLS を見つけて保存できる`, async ({ sw, extPage, server }) => {
    await chooseOpfsFolder(extPage);
    const { tabIds } = await openWindowWith(sw, [`${server.origin}${path}`]);
    await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => `${m.kind}:${m.status}`), { timeout: 15_000 }).toEqual(['hls:ok']);
    expect((await mediaOf(sw, tabIds[0]))[0]).toMatchObject({ width: 640, height: 360 });
    await saveFirstMedia(sw, tabIds[0]);
    await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['done']);
    const [video] = await videosInDb(extPage);
    const mp4 = await describeMp4(await opfsFileBytes(extPage, video.filename));
    expect(mp4).toMatchObject({ width: 640, height: 360, audio: true });
    expect(mp4.duration).toBeGreaterThan(5.5);
  });
}

test('鍵をそのまま配る SAMPLE-AES の HLS は、DRM ではなく未対応の暗号化として理由を出して断る', async ({ sw, server }) => {
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/sample`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.reason), { timeout: 15_000 }).toEqual(['encryption']);
});

test('プレイリストらしい URL でも、中身が HLS でなければ動画として並べない', async ({ sw, server }) => {
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/plain`, `${server.origin}/fake-playlist`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  await expect.poll(() => server.state.counts.get('/api/playlist') ?? 0).toBeGreaterThan(1);
  expect(await mediaOf(sw, tabIds[1])).toEqual([]);
});

test('中身を確かめて見つけたプレイリストは、再読み込みしても見つけ直し、確かめている間にページが変わったら新しいページに付けない', async ({ sw, server }) => {
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/noext+text`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  const [before] = await mediaOf(sw, tabIds[0]);
  await sw.evaluate((id) => chrome.tabs.reload(id), tabIds[0]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.id), { timeout: 15_000 }).not.toContain(before.id);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);

  await sw.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: tabIds[0], url: `${server.origin}/watch/noext+text+slowcheck` });
  // ページの取得の後に、拡張が中身を確かめに来た（その応答は遅れて届く）ところで、別のページへ移る。
  await expect.poll(() => server.state.counts.get('/media/noext+text+slowcheck/master') ?? 0, { timeout: 15_000 }).toBe(2);
  await sw.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: tabIds[0], url: `${server.origin}/blank` });
  await new Promise((r) => setTimeout(r, 4000));
  expect(await mediaOf(sw, tabIds[0])).toEqual([]);
});

test('中身を確かめている間に、ページが同じ URL のまま履歴を書き換えても、見つけた動画を並べる', async ({ sw, server }) => {
  // 拡張の確認の応答が届く前に、ページが replaceState する。
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/noext+text+slowcheck+replace`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
});

// 見つけたときの確認は転送を断る（ページが書いた URL から別の先へ連れて行かれないように）ので「調べられませんでした」と並ぶが、
// 保存は転送に従って進められる。
test('画質のプレイリストが別の場所へ転送され、転送前の場所はどのパスにも HTML を 200 で返す HLS も、転送後の場所からセグメントを取って保存できる', async ({ sw, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/moved`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0]))[0]?.status, { timeout: 15_000 }).toBe('unknown');
  await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['done']);
  const [video] = await videosInDb(extPage);
  expect(await describeMp4(await opfsFileBytes(extPage, video.filename))).toMatchObject({ width: 640, height: 360, audio: true });
  expect(server.state.videoRequests.filter((r) => /^\/media\/moved\/segment-/.test(r.path))).toEqual([]);
});

test('セグメントが動画でないものを返したら、どの切れ端で何を受け取ったかを、配信元の URL を伏せて履歴に残す', async ({ sw, extPage, server }) => {
  await chooseOpfsFolder(extPage);
  const { tabIds } = await openWindowWith(sw, [`${server.origin}/watch/badseg`]);
  await expect.poll(async () => (await mediaOf(sw, tabIds[0])).map((m) => m.status), { timeout: 15_000 }).toEqual(['ok']);
  await saveFirstMedia(sw, tabIds[0]);
  await expect.poll(async () => (await videosInDb(extPage)).map((v) => v.status), { timeout: 30_000 }).toEqual(['failed']);
  const { message } = (await videosInDb(extPage))[0].error;
  expect(message).toMatch(/^動画の切れ端（segment-\d-1\.ts）の中身が動画ではありませんでした（HTTP 200、text\/html、\d+ バイト、先頭が HTML）$/);
  for (const secret of ['127.0.0.1', 'localhost', 'media/', 'token', 'secret']) expect(message).not.toContain(secret);
});
