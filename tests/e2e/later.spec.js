import { join } from 'node:path';
import { test, expect, tabIdOf, listBookmarks, thumbInfo, closeTo, openList, openWindowWith, openSidePanel, SCREENSHOT_DIR } from './support/fixtures.js';
import { COLORS } from './support/server.js';

const listLater = (extPage) =>
  extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const list = await db.listLater();
    const thumbs = {};
    for (const l of list) {
      const t = await db.getLaterThumb(l.id);
      if (t) {
        const bmp = await createImageBitmap(t.blob);
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        c.getContext('2d').drawImage(bmp, 0, 0);
        thumbs[l.id] = { kind: t.kind, center: [...c.getContext('2d').getImageData(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2), 1, 1).data.slice(0, 3)] };
      }
    }
    db.close();
    return list.map((l) => ({ ...l, thumb: thumbs[l.id] ?? null }));
  });

const addLater = (extPage, items) =>
  extPage.evaluate(async (items) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const ids = {};
    for (const it of items) {
      let thumb = null;
      if (it.color) {
        const c = new OffscreenCanvas(480, 270);
        const ctx = c.getContext('2d');
        ctx.fillStyle = it.color;
        ctx.fillRect(0, 0, 480, 270);
        thumb = { blob: await c.convertToBlob({ type: 'image/webp' }), kind: 'og-image', width: 480, height: 270 };
      }
      ids[it.title] = (await db.addLater(it, { thumb })).item.id;
    }
    db.close();
    return ids;
  }, items);

const command = (sw, tabId) => sw.evaluate(async (id) => globalThis.pagemark.onCommand('add-later', await chrome.tabs.get(id)), tabId);
const pageMenu = (sw, tabId) =>
  sw.evaluate(async (id) => globalThis.pagemark.onMenuClicked({ menuItemId: 'pagemark-later-page' }, await chrome.tabs.get(id)), tabId);
const linkMenu = (sw, tabId, linkUrl) =>
  sw.evaluate(
    async ({ id, linkUrl }) => globalThis.pagemark.onMenuClicked({ menuItemId: 'pagemark-later-link', linkUrl, frameId: 0 }, await chrome.tabs.get(id)),
    { id: tabId, linkUrl },
  );

test.describe('あとで見るに足す', () => {
  test('ショートカットと右クリックで今のページを足し、動画のサムネ・og:image の順で画像を取る。同じページは 1 件のまま', async ({ context, sw, server, extPage }) => {
    const og = await context.newPage();
    await og.goto(`${server.origin}/og`);
    const poster = await context.newPage();
    await poster.goto(`${server.origin}/video/poster`);

    await poster.bringToFront();
    expect(await command(sw, await tabIdOf(sw, `${server.origin}/video/poster`))).toMatchObject({ status: 'created' });
    await og.bringToFront();
    const ogTab = await tabIdOf(sw, `${server.origin}/og`);
    expect(await pageMenu(sw, ogTab)).toMatchObject({ status: 'created' });
    expect(await command(sw, ogTab)).toMatchObject({ status: 'exists' });

    const list = await listLater(extPage);
    expect(list.map((l) => l.title)).toEqual(['og ページ', 'poster 動画']);
    expect(list[0]).toMatchObject({ siteName: 'テストサイト', needsThumb: false, thumbKind: 'og-image' });
    expect(closeTo(list[0].thumb.center, COLORS.og)).toBe(true);
    expect(list[1].thumbKind).toBe('video-poster');
    expect(closeTo(list[1].thumb.center, COLORS.poster)).toBe(true);
    // あとで見るはブックマークとは別。
    expect(await listBookmarks(extPage)).toEqual([]);
  });

  test('og:image も動画も無いページは、タブの画面を撮って使う', async ({ context, sw, server, extPage }) => {
    const page = await context.newPage();
    await page.goto(`${server.origin}/article/shot`);
    await page.bringToFront();
    await command(sw, await tabIdOf(sw, `${server.origin}/article/shot`));
    const [item] = await listLater(extPage);
    expect(item.thumbKind).toBe('screenshot');
    expect(closeTo(item.thumb.center, COLORS.page)).toBe(true);
  });

  test('リンクの右クリックではリンクの文字で足し、開いたときにページのタイトルと画像で埋める', async ({ context, sw, server, extPage }) => {
    const links = await context.newPage();
    await links.goto(`${server.origin}/later-links`);
    const linksTab = await tabIdOf(sw, `${server.origin}/later-links`);
    expect(await linkMenu(sw, linksTab, `${server.origin}/og?from=links`)).toMatchObject({ status: 'created' });
    expect(await linkMenu(sw, linksTab, `${server.origin}/video/poster`)).toMatchObject({ status: 'created' });
    expect(await linkMenu(sw, linksTab, 'mailto:a@example.com')).toMatchObject({ status: 'unsupported' });

    let list = await listLater(extPage);
    expect(list.map((l) => [l.title, l.needsThumb, l.thumb])).toEqual([
      ['動画のサムネ', true, null],
      ['og の 記事を読む', true, null],
    ]);

    // 裏のタブで開いただけでも、og:image が取れれば埋める。
    await context.newPage().then((p) => p.goto(`${server.origin}/og?from=links`));
    await links.bringToFront();
    await expect.poll(async () => (await listLater(extPage)).find((l) => l.url.includes('/og'))?.thumbKind).toBe('og-image');
    // 撮れる画面もページの画像も無いうちは、アイコンで埋めずに表示されるまで待つ。
    const article = await linkMenu(sw, linksTab, `${server.origin}/article/later`);
    const bg = await context.newPage();
    await links.bringToFront();
    await bg.goto(`${server.origin}/article/later`);
    await sw.evaluate(async (id) => globalThis.pagemark.fillLaterFor(id), await tabIdOf(sw, `${server.origin}/article/later`));
    expect((await listLater(extPage)).find((l) => l.id === article.item.id).needsThumb).toBe(true);
    await bg.bringToFront();
    await expect.poll(async () => (await listLater(extPage)).find((l) => l.id === article.item.id).thumbKind).toBe('screenshot');

    list = await listLater(extPage);
    const og = list.find((l) => l.url.includes('/og'));
    expect(og).toMatchObject({ title: 'og ページ', siteName: 'テストサイト', needsThumb: false });
    expect(closeTo(og.thumb.center, COLORS.og)).toBe(true);
    expect(list.find((l) => l.url.includes('/video/poster')).needsThumb).toBe(true);
  });
});

test('サイドパネル：「このページ」のボタンで足し外しし、「あとで」タブに新しい順のカードと件数を出す', async ({ context, sw, server, extensionId, extPage }) => {
  await addLater(extPage, [{ url: 'https://old.example/', title: '前に足した記事', color: '#3b82f6', createdAt: Date.now() - 1e6 }]);
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/og`]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-page').click();
  const toggle = panel.locator('#later-toggle');
  await expect(toggle).toHaveText('あとで見る');
  await toggle.click();
  await expect(toggle).toHaveText('あとで見る から外す');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('#notice')).toHaveText('あとで見る に追加しました');

  await expect(panel.locator('#later-mark')).toHaveText('2');
  await panel.locator('#tab-later').click();
  await expect(panel.locator('#later-count')).toHaveText('2 件（新しい順）');
  await expect(panel.locator('#later-list .sp-title')).toHaveText(['og ページ', '前に足した記事']);
  await expect(panel.locator('#later-list .sp-card').first()).toHaveAttribute('aria-current', 'page');
  await expect(panel.locator('#later-list .sp-card').first().locator('img.cover')).toBeVisible();
  await panel.locator('#panel-later').screenshot({ path: join(SCREENSHOT_DIR, 'sidepanel-later.png') });

  // もう一度押すと外れ、タブの件数も減る。
  await panel.locator('#tab-page').click();
  await toggle.click();
  await expect(toggle).toHaveText('あとで見る');
  await expect(panel.locator('#later-mark')).toHaveText('1');

  // カードの「ブックマークへ」で移すと、「このページ」も登録済みの編集と、外れたボタンに変わる。
  await toggle.click();
  await expect(toggle).toHaveText('あとで見る から外す');
  await panel.locator('#tab-later').click();
  await panel.locator('#later-list .sp-card', { hasText: 'og ページ' }).locator('.later-move').click();
  await panel.locator('#tab-page').click();
  await expect(toggle).toHaveText('あとで見る');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'edit');

  // カードを押すと、パネルではなく今のタブで開く。
  await panel.locator('#tab-later').click();
  await panel.locator('#later-list .sp-card', { hasText: '前に足した記事' }).locator('.sp-thumb').click();
  await expect.poll(() => sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.pendingUrl || t.url), tabIds[0])).toBe('https://old.example/');
  expect(panel.url()).toContain('/sidepanel/sidepanel.html');
});

test('サイドパネル：カードから「見た」「ブックマークへ」「×」ができ、列数はパネルの幅で変わる', async ({ context, sw, server, extensionId, extPage }) => {
  const now = Date.now();
  await addLater(extPage, [
    { url: `${server.origin}/article/seen`, title: '見た記事', color: '#ef4444', createdAt: now - 3000 },
    { url: `${server.origin}/article/keep`, title: '残す記事', color: '#10b981', createdAt: now - 2000 },
    { url: `${server.origin}/article/gone`, title: 'もう見ない記事', color: '#64748b', createdAt: now - 1000 },
  ]);
  const { windowId } = await openWindowWith(sw, [`${server.origin}/blank`]);
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 320, height: 560 });
  await panel.goto(`chrome-extension://${extensionId}/sidepanel/sidepanel.html?windowId=${windowId}`);
  await panel.waitForSelector('body[data-ready="true"]');
  await panel.locator('#tab-later').click();
  const cards = panel.locator('#later-list .sp-card');
  await expect(cards).toHaveCount(3);

  const columns = () =>
    cards.evaluateAll((list) => list.filter((c) => Math.abs(c.getBoundingClientRect().top - list[0].getBoundingClientRect().top) < 1).length);
  for (const [width, expected] of [[320, 1], [600, 2], [900, 3]]) {
    await panel.setViewportSize({ width, height: 560 });
    await expect.poll(columns).toBe(expected);
  }

  await cards.filter({ hasText: '見た記事' }).getByRole('button', { name: '見た記事: 見た（あとで見るから外す）' }).click();
  await expect(panel.locator('#later-notice')).toHaveText('見たページを外しました');
  await expect(cards).toHaveCount(2);

  await cards.filter({ hasText: '残す記事' }).locator('.later-move').click();
  await expect(panel.locator('#later-notice')).toHaveText('ブックマークに移しました');
  const [bm] = await listBookmarks(extPage);
  expect(bm).toMatchObject({ title: '残す記事', url: `${server.origin}/article/keep`, thumbKind: 'og-image' });
  expect(closeTo((await thumbInfo(extPage, bm.id)).center, [16, 185, 129])).toBe(true);
  await panel.locator('#tab-bookmarks').click();
  await expect(panel.locator('#sp-list .sp-title')).toHaveText(['残す記事']);
  await panel.locator('#tab-later').click();

  await cards.filter({ hasText: 'もう見ない記事' }).locator('.later-dismiss').click();
  await expect(panel.locator('#later-notice')).toHaveText('×を付けて外しました');
  await expect(cards).toHaveCount(0);
  await expect(panel.locator('#later-count')).toHaveText('あとで見るページはありません');
  await expect(panel.locator('#later-mark')).toBeHidden();
  const dismissed = await sw.evaluate(async () => Object.values((await chrome.storage.local.get('dismissed')).dismissed ?? {}));
  expect(dismissed).toEqual([expect.objectContaining({ url: `${server.origin}/article/gone`, title: 'もう見ない記事' })]);

});

test('一覧ページ：「あとで見る」でカードを新しい順に出し、カードから外す・移す・×ができる', async ({ context, sw, server, extensionId, extPage }) => {
  const now = Date.now();
  await addLater(extPage, [
    { url: `${server.origin}/article/a`, title: '一つ目', color: '#ef4444', createdAt: now - 3000 },
    { url: `${server.origin}/article/b`, title: '二つ目', color: '#f59e0b', createdAt: now - 2000 },
    { url: `${server.origin}/article/c`, title: '三つ目', createdAt: now - 1000, needsThumb: true },
  ]);
  const list = await openList(context, extensionId);
  await expect(list.locator('#later-count')).toHaveText('3');
  await list.locator('#later-filter').click();
  await expect(list.locator('#later-filter')).toHaveAttribute('aria-pressed', 'true');
  await expect(list.locator('#status')).toHaveText('3 件（あとで見る・新しい順）');
  await expect(list.locator('.card .title')).toHaveText(['三つ目', '二つ目', '一つ目']);
  await expect(list.locator('.card', { hasText: '二つ目' }).locator('.thumb img.cover')).toBeVisible();
  // 画像待ちの項目はサイトのアイコンで代わりにする。
  await expect(list.locator('.card', { hasText: '三つ目' }).locator('.thumb img.icon')).toBeVisible();
  await expect(list.locator('.card time').first()).toHaveText(/^追加 \d{4}\/\d{2}\/\d{2}$/);
  await list.screenshot({ path: join(SCREENSHOT_DIR, 'list-later.png') });

  await list.locator('.card', { hasText: '三つ目' }).getByRole('button', { name: '見た（あとで見るから外す）' }).click();
  await expect(list.locator('.card')).toHaveCount(2);
  await list.locator('.card', { hasText: '二つ目' }).getByRole('button', { name: 'ブックマークに移す' }).click();
  await expect(list.locator('#status')).toHaveText('ブックマークに移しました');
  await expect(list.locator('.card .title')).toHaveText(['一つ目']);
  await list.locator('.card', { hasText: '一つ目' }).getByRole('button', { name: '×（もう見ない）を付けて外す' }).click();
  await expect(list.locator('.card')).toHaveCount(0);
  await expect(list.locator('#empty')).toHaveText('あとで見るページはありません');
  await expect(list.locator('#later-count')).toHaveText('0');
  await expect(list.locator('#dismissed-count')).toHaveText('1');

  // フォルダを選ぶとブックマークの表示に戻り、移したブックマークが出る。
  await list.locator('.node-row', { hasText: 'すべて' }).click();
  await expect(list.locator('#later-filter')).toHaveAttribute('aria-pressed', 'false');
  await expect(list.locator('.card .title')).toHaveText(['二つ目']);
  expect((await listBookmarks(extPage)).map((b) => b.title)).toEqual(['二つ目']);
  await expect(list.locator('.node-row[aria-selected="true"]')).toHaveText(/すべて/);
  void sw;
});

test('書き出しとバックアップにあとで見るが入り、置き換えの読み込みで戻る', async ({ context, sw, extensionId, extPage }) => {
  await addLater(extPage, [
    { url: 'https://a.example/', title: '画像つき', color: '#8b5cf6' },
    { url: 'https://b.example/', title: '画像待ち', needsThumb: true },
  ]);
  const list = await openList(context, extensionId);
  const downloadPromise = list.waitForEvent('download');
  await list.locator('#export').click();
  const file = await (await downloadPromise).path();
  await expect(list.locator('#status')).toHaveText('0 件を書き出しました（あとで見る 2 件も）');
  const before = await listLater(extPage);

  const backup = await sw.evaluate(() => globalThis.pagemark.backupNow());
  expect(backup.ok).toBe(true);

  await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    await db.clearAll();
    db.close();
  });
  await list.locator('#import-file').setInputFiles(file);
  await expect(list.locator('#import-summary')).toContainText('あとで見る 2 件');
  await list.locator('#import-dialog input[value="replace"]').check();
  await list.locator('#import-dialog button[value="ok"]').click();
  await expect(list.locator('#confirm-message')).toHaveText('今あるフォルダとブックマーク、あとで見るをすべて消して、ファイルの内容に置き換えます。元に戻せません。');
  await list.locator('#confirm-ok').click();
  await expect(list.locator('#status')).toHaveText('0 件を読み込みました（あとで見る 2 件も戻しました）');
  expect(await listLater(extPage)).toEqual(before);
  await expect(list.locator('#later-count')).toHaveText('2');
});
