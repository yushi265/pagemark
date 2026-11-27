import { join } from 'node:path';
import { test, expect, seedBookmarks, openList, listBookmarks, SCREENSHOT_DIR } from './support/fixtures.js';

const fresh = () => ({ state: 'ok', status: 200, method: 'HEAD', checkedAt: Date.now() });

function sample(server) {
  return {
    folders: [{ name: '技術' }, { name: 'JavaScript', parent: '技術' }, { name: '料理' }, { name: '旅行' }],
    bookmarks: [
      { title: 'Node.js の非同期処理', url: 'https://nodejs.example/async', folder: 'JavaScript', color: '#3b82f6', text: 'イベントループとプロミスの解説', favorite: true, createdAt: Date.now() - 5e6, linkCheck: fresh() },
      { title: 'カレーの作り方', url: 'https://cook.example/curry', folder: '料理', color: '#f59e0b', text: '玉ねぎを飴色になるまで炒める', createdAt: Date.now() - 4e6, linkCheck: fresh() },
      { title: '京都の紅葉', url: 'https://travel.example/kyoto', folder: '旅行', color: '#dc2626', text: '清水寺と嵐山の見頃', favorite: true, createdAt: Date.now() - 3e6, linkCheck: fresh() },
      { title: 'CSS Grid 入門', url: 'https://css.example/grid', folder: '技術', color: '#10b981', text: 'grid-template-columns の使い方', createdAt: Date.now() - 2e6, linkCheck: fresh() },
      { title: 'フォルダなしのメモ', url: 'https://memo.example/', text: 'あとで読む', createdAt: Date.now() - 1e6, linkCheck: fresh() },
      { title: '動くページ', url: `${server.origin}/status/200`, createdAt: Date.now() - 9e6, linkCheck: { state: 'not_found', status: 404, checkedAt: Date.now() - 2 * 864e5 } },
    ],
  };
}

const cardTitles = (page) => page.locator('.card .title').allTextContents();
const treeRow = (page, name) => page.locator('.node-row', { has: page.locator('.name', { hasText: new RegExp(`^${name}$`) }) });

test('一覧：カード表示・フォルダ選択・お気に入り絞り込み・全文検索', async ({ context, extensionId, extPage, server }) => {
  await seedBookmarks(extPage, sample(server));
  const page = await openList(context, extensionId);
  await expect(page.locator('.card')).toHaveCount(6);
  await expect(page.locator('#status')).toHaveText('6 件');
  const first = page.locator('.card').filter({ hasText: 'フォルダなしのメモ' });
  await expect(first.locator('.site')).toContainText('memo.example');
  await expect(first.locator('time')).toContainText('登録 ');
  await expect(first.locator('.link-status')).toHaveText('OK');
  await expect(page.locator('.card').filter({ hasText: 'カレー' }).locator('.thumb img.cover')).toHaveAttribute('src', /^blob:/);
  // 期限切れの確認結果は開いたときに確かめ直される。
  await expect(page.locator('.card').filter({ hasText: '動くページ' }).locator('.link-status')).toHaveText('OK');
  await page.screenshot({ path: join(SCREENSHOT_DIR, 'list.png') });

  await treeRow(page, '技術').click();
  expect(await cardTitles(page)).toEqual(['CSS Grid 入門']);
  await treeRow(page, '技術').locator('.twisty').click();
  await treeRow(page, 'JavaScript').click();
  expect(await cardTitles(page)).toEqual(['Node.js の非同期処理']);
  await treeRow(page, 'フォルダなし').click();
  expect((await cardTitles(page)).sort()).toEqual(['フォルダなしのメモ', '動くページ'].sort());

  await treeRow(page, 'すべて').click();
  await page.locator('#fav-filter').click();
  expect((await cardTitles(page)).sort()).toEqual(['Node.js の非同期処理', '京都の紅葉'].sort());
  await page.locator('.card').filter({ hasText: 'カレー' }).count();
  await page.locator('#fav-filter').click();
  await page.locator('.card').filter({ hasText: 'カレー' }).locator('[data-action="star"]').click();
  await expect(page.locator('.card').filter({ hasText: 'カレー' }).locator('[data-action="star"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#fav-filter').click();
  await expect(page.locator('.card')).toHaveCount(3);
  await page.locator('#fav-filter').click();

  await page.locator('#search').fill('飴色');
  await expect.poll(() => cardTitles(page)).toEqual(['カレーの作り方']);
  await expect(page.locator('#status')).toContainText('全フォルダから検索');
  await page.locator('#search').fill('京都 嵐山');
  await expect.poll(() => cardTitles(page)).toEqual(['京都の紅葉']);
  await page.locator('#search').fill('ＧＲＩＤ');
  await expect.poll(() => cardTitles(page)).toEqual(['CSS Grid 入門']);
  await page.locator('#search').fill('travel.example');
  await expect.poll(() => cardTitles(page)).toEqual(['京都の紅葉']);
  await page.locator('#search').fill('存在しない言葉');
  await expect(page.locator('#empty')).toHaveText('検索に一致するブックマークはありません');
  await page.locator('#search').fill('');
  await expect(page.locator('.card')).toHaveCount(6);
});

test('フォルダの作成・名前変更・D&D 移動、カードのフォルダへのドロップ、確認付きの削除', async ({ context, extensionId, extPage, server }) => {
  await seedBookmarks(extPage, sample(server));
  const page = await openList(context, extensionId);

  await page.locator('#new-folder').click();
  await page.locator('#folder-name').fill('あとで読む');
  await page.locator('#folder-form button[value="ok"]').click();
  await expect(treeRow(page, 'あとで読む')).toHaveAttribute('aria-selected', 'true');

  await treeRow(page, 'あとで読む').hover();
  await treeRow(page, 'あとで読む').locator('[data-action="rename"]').click();
  await page.locator('#folder-name').fill('積読');
  await page.locator('#folder-form button[value="ok"]').click();
  await expect(treeRow(page, '積読')).toBeVisible();

  // フォルダ「料理」を「積読」の下へドラッグ。
  await treeRow(page, '料理').dragTo(treeRow(page, '積読'));
  await expect.poll(async () => {
    const folders = await extPage.evaluate(async () => {
      const { PagemarkDb } = await import('/lib/db.js');
      return (await PagemarkDb.open()).listFolders();
    });
    const tsundoku = folders.find((f) => f.name === '積読');
    return folders.find((f) => f.name === '料理').parentId === tsundoku.id;
  }).toBe(true);
  // 移動先は自動で開かれ、中身が見える。
  await expect(treeRow(page, '料理')).toBeVisible();

  // 自分の配下へは落とせない。
  await treeRow(page, '積読').dragTo(treeRow(page, '料理'));
  expect((await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    return (await PagemarkDb.open()).listFolders();
  })).find((f) => f.name === '積読').parentId).toBeNull();

  // カードを「積読」へドロップ。
  await treeRow(page, 'すべて').click();
  await page.locator('.card').filter({ hasText: 'フォルダなしのメモ' }).dragTo(treeRow(page, '積読'));
  await treeRow(page, '積読').click();
  await expect.poll(() => cardTitles(page)).toEqual(['フォルダなしのメモ']);

  // 「積読」を消すと、子フォルダ「料理」とその中身、直下のメモもまとめて消える。件数を確認ダイアログで示す。
  await treeRow(page, '積読').hover();
  await treeRow(page, '積読').locator('[data-action="delete"]').click();
  await expect(page.locator('#confirm-message')).toHaveText(
    'フォルダ「積読」を削除します。中のサブフォルダ 1 個とブックマーク 2 件も一緒に削除され、元に戻せません。',
  );
  await page.locator('#confirm-dialog').screenshot({ path: join(SCREENSHOT_DIR, 'list-delete-confirm.png') });
  await page.locator('#confirm-dialog button[value="cancel"]').click();
  await expect(treeRow(page, '積読')).toBeVisible();
  await treeRow(page, '積読').hover();
  await treeRow(page, '積読').locator('[data-action="delete"]').click();
  await page.locator('#confirm-ok').click();
  await expect(treeRow(page, '積読')).toHaveCount(0);
  await expect(treeRow(page, '料理')).toHaveCount(0);
  const titles = (await listBookmarks(extPage)).map((b) => b.title).sort();
  expect(titles).toEqual(['CSS Grid 入門', 'Node.js の非同期処理', '京都の紅葉', '動くページ'].sort());
  await expect(page.locator('#status')).toHaveText('4 件');
});

test('編集ダイアログ（#edit= で開く）でタイトル・フォルダ・星を変えられる', async ({ context, extensionId, extPage, server }) => {
  const { ids } = await seedBookmarks(extPage, sample(server));
  const page = await openList(context, extensionId, `#edit=${ids['カレーの作り方']}`);
  await expect(page.locator('#edit-dialog')).toBeVisible();
  await expect(page.locator('#edit-title')).toHaveValue('カレーの作り方');
  await page.locator('#edit-title').fill('スパイスカレー');
  await page.locator('#edit-folder').selectOption({ label: '旅行' });
  await page.locator('#edit-favorite').click();
  await page.locator('#edit-form button[value="save"]').click();
  await treeRow(page, '旅行').click();
  await expect.poll(() => cardTitles(page)).toEqual(['京都の紅葉', 'スパイスカレー']);
  const bm = (await listBookmarks(extPage)).find((b) => b.id === ids['カレーの作り方']);
  expect(bm).toMatchObject({ title: 'スパイスカレー', favorite: true });
});

test('ショートカットで既存ページを登録しようとして popup が開けないときは一覧の編集を開く', async ({ context, sw, extPage, server }) => {
  await seedBookmarks(extPage, { bookmarks: [{ title: '既存', url: `${server.origin}/article/existing` }] });
  const target = await context.newPage();
  await target.goto(`${server.origin}/article/existing?again=1`);
  const listPagePromise = context.waitForEvent('page', (p) => p.url().includes('/pages/list.html#edit='));
  const result = await sw.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    chrome.action.openPopup = () => Promise.reject(new Error('no focused window'));
    return globalThis.pagemark.onCommand('register-page', tab);
  }, `${server.origin}/article/existing?again=1`);
  expect(result).toMatchObject({ status: 'exists', opened: 'list' });
  const listPage = await listPagePromise;
  await listPage.waitForSelector('body[data-ready="true"]');
  await expect(listPage.locator('#edit-dialog')).toBeVisible();
  await expect(listPage.locator('#edit-title')).toHaveValue('既存');
  expect(await listBookmarks(extPage)).toHaveLength(1);
});

test('一覧を開いたまま別タブでショートカット登録すると、一覧にすぐ現れる', async ({ context, sw, extensionId, server }) => {
  const list = await openList(context, extensionId);
  await expect(list.locator('#status')).toHaveText('0 件');
  const target = await context.newPage();
  await target.goto(`${server.origin}/article/live`);
  await target.bringToFront();
  const result = await sw.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    return globalThis.pagemark.onCommand('register-page', tab);
  }, `${server.origin}/article/live`);
  expect(result.status).toBe('created');
  await expect(list.locator('.card .title')).toHaveText(['記事 live']);
  await expect(list.locator('#status')).toHaveText('1 件');
});

test('編集ダイアログを開いている間に別の画面で変わった項目は、タイトルだけ直して保存しても書き戻さない', async ({ context, extensionId, extPage, server }) => {
  const { ids, folderIds } = await seedBookmarks(extPage, sample(server));
  const id = ids['カレーの作り方'];
  const page = await openList(context, extensionId, `#edit=${id}`);
  await expect(page.locator('#edit-dialog')).toBeVisible();
  await extPage.evaluate(async ({ id, folder }) => {
    const { PagemarkDb } = await import('/lib/db.js');
    await (await PagemarkDb.open()).updateBookmark(id, { favorite: true, folderId: folder });
  }, { id, folder: folderIds['旅行'] });
  await page.locator('#edit-title').fill('タイトルだけ変更');
  await page.locator('#edit-form button[value="save"]').click();
  await expect.poll(async () => (await listBookmarks(extPage)).find((b) => b.id === id)?.title).toBe('タイトルだけ変更');
  expect((await listBookmarks(extPage)).find((b) => b.id === id)).toMatchObject({ favorite: true, folderId: folderIds['旅行'] });
});
