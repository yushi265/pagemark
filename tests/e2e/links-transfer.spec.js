import { readFile } from 'node:fs/promises';
import { test, expect, seedBookmarks, openList, listBookmarks } from './support/fixtures.js';

test('リンク確認：200/301/404/410/500/接続不可/時間切れを見分け、24 時間以内は確かめ直さない', async ({ context, extensionId, extPage, server }) => {
  test.setTimeout(90_000);
  const o = server.origin;
  const cases = [
    ['200', `${o}/status/200`, 'ok', 'OK'],
    ['301', `${o}/status/301`, 'redirect', `転送 → ${new URL(o).host}`],
    ['404', `${o}/status/404`, 'not_found', 'リンク切れ 404'],
    ['410', `${o}/status/410`, 'not_found', 'リンク切れ 410'],
    ['500', `${o}/status/500`, 'server_error', 'サーバーエラー 500'],
    ['dead', `${server.deadOrigin}/`, 'unreachable', 'つながらない'],
    ['slow', `${o}/status/slow`, 'timeout', '時間切れ'],
  ];
  await seedBookmarks(extPage, { bookmarks: cases.map(([title, url], i) => ({ title, url, createdAt: Date.now() - i * 1000 })) });
  const page = await openList(context, extensionId);
  const chip = (title) => page.locator('.card').filter({ has: page.locator('.title', { hasText: new RegExp(`^${title}$`) }) }).locator('.link-status');

  await expect(chip('slow')).toHaveText('確認中…');
  for (const [title, , , label] of cases) await expect(chip(title)).toHaveText(label, { timeout: 15_000 });
  await expect(chip('301')).toHaveAttribute('title', new RegExp(`転送先: ${o}/status/moved-target`));

  const stored = await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    return (await PagemarkDb.open()).listLinkChecks();
  });
  const byState = Object.fromEntries(
    (await listBookmarks(extPage)).map((b) => [b.title, stored.find((s) => s.id === b.id)]),
  );
  for (const [title, , state] of cases) {
    expect(byState[title].state).toBe(state);
    expect(Date.now() - byState[title].checkedAt).toBeLessThan(60_000);
  }
  expect(byState['301'].location).toBe(`${o}/status/moved-target`);

  const before = server.state.counts.get('/status/404');
  await page.reload();
  await page.waitForSelector('body[data-ready="true"]');
  await expect(chip('404')).toHaveText('リンク切れ 404');
  await page.waitForTimeout(1000);
  expect(server.state.counts.get('/status/404')).toBe(before);
});

test('書き出した JSON を「置き換え」と「追加」で読み込める（サムネイル込み）', async ({ context, extensionId, extPage, server }) => {
  await seedBookmarks(extPage, {
    folders: [{ name: '保存' }],
    bookmarks: [
      { title: 'エクスポート元', url: 'https://export.example/a', folder: '保存', color: '#7c3aed', text: '書き出しの本文', favorite: true },
      { title: 'もう一つ', url: 'https://export.example/b' },
    ],
  });
  const page = await openList(context, extensionId);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export').click()]);
  expect(download.suggestedFilename()).toMatch(/^pagemark-\d{8}-\d{4}\.json$/);
  const path = await download.path();
  const json = JSON.parse(await readFile(path, 'utf8'));
  expect(json.bookmarks).toHaveLength(2);
  expect(json.bookmarks.find((b) => b.title === 'エクスポート元').thumbnail.data.length).toBeGreaterThan(50);
  await expect(page.locator('#status')).toHaveText('2 件を書き出しました');

  // 置き換え: 手元に別のブックマークを足してから読み込むと、ファイルの内容だけになる。
  await seedBookmarks(extPage, { bookmarks: [{ title: '後から足した', url: 'https://later.example/' }] });
  await page.locator('#import-file').setInputFiles(path);
  await expect(page.locator('#import-summary')).toContainText('フォルダ 1 個、ブックマーク 2 件');
  await page.locator('#import-dialog input[value="replace"]').check();
  await page.locator('#import-dialog button[value="ok"]').click();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#status')).toContainText('2 件を読み込みました');
  expect((await listBookmarks(extPage)).map((b) => b.title).sort()).toEqual(['もう一つ', 'エクスポート元'].sort());
  await expect(page.locator('.card').filter({ hasText: 'エクスポート元' }).locator('img.cover')).toHaveAttribute('src', /^blob:/);
  await page.locator('#search').fill('書き出しの本文');
  await expect(page.locator('.card .title')).toHaveText(['エクスポート元']);
  await page.locator('#search').fill('');

  // 追加: 同じファイルなら全件が登録済みとして飛ばされる。
  await page.locator('#import-file').setInputFiles(path);
  await page.locator('#import-dialog button[value="ok"]').click();
  await expect(page.locator('#status')).toContainText('0 件を読み込みました（登録済みの 2 件は飛ばしました）');
  expect(await listBookmarks(extPage)).toHaveLength(2);
});
