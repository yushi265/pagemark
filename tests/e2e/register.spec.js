import { join } from 'node:path';
import { test, expect, tabIdOf, listBookmarks, thumbInfo, closeTo, openList, SCREENSHOT_DIR } from './support/fixtures.js';
import { COLORS } from './support/server.js';

async function openTarget(context, url) {
  const page = await context.newPage();
  await page.goto(url);
  await page.bringToFront();
  return page;
}

async function runCommand(sw, tabId) {
  return sw.evaluate(async (id) => globalThis.pagemark.onCommand('register-page', await chrome.tabs.get(id)), tabId);
}

async function runContextMenu(sw, tabId) {
  return sw.evaluate(
    async (id) => globalThis.pagemark.onMenuClicked({ menuItemId: 'pagemark-register' }, await chrome.tabs.get(id)),
    tabId,
  );
}

async function openPopupFor(context, sw, extensionId, tabId) {
  const pagePromise = context.waitForEvent('page', (p) => p.url().includes('/popup/popup.html'));
  await sw.evaluate(
    ({ url }) => chrome.windows.create({ url, type: 'popup', width: 380, height: 640 }),
    { url: `chrome-extension://${extensionId}/popup/popup.html?tabId=${tabId}` },
  );
  const popup = await pagePromise;
  await popup.setViewportSize({ width: 360, height: 640 });
  await popup.waitForLoadState();
  return popup;
}

test.describe('登録の 3 経路', () => {
  test('popup から登録し、再度開くと既存の編集になる', async ({ context, sw, extensionId, server, extPage }) => {
    const url = `${server.origin}/og?utm=1`;
    const target = await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);

    const popup = await openPopupFor(context, sw, extensionId, tabId);
    await expect(popup.locator('#form')).toHaveAttribute('data-mode', 'create');
    await expect(popup.locator('#title')).toHaveValue('og ページ');
    await popup.locator('#title').fill('og ページ（popup で登録）');
    await popup.locator('#favorite').click();
    await popup.locator('#submit').click();
    await expect(popup.locator('#notice')).toHaveText('登録しました');
    await expect(popup.locator('#form')).toHaveAttribute('data-mode', 'edit');
    await expect(popup.locator('#thumb')).toBeVisible();
    await popup.locator('main').screenshot({ path: join(SCREENSHOT_DIR, 'popup-registered.png') });

    const [bm] = await listBookmarks(extPage);
    expect(bm).toMatchObject({ title: 'og ページ（popup で登録）', favorite: true, siteName: 'テストサイト', url });
    const thumb = await thumbInfo(extPage, bm.id);
    expect(thumb.kind).toBe('og-image');
    expect(thumb.type).toBe('image/webp');
    expect(thumb.width).toBe(480);
    expect(closeTo(thumb.center, COLORS.og)).toBe(true);

    await expect.poll(() => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId)).toContain('登録済み');
    await popup.close();

    // 同じページ（クエリ違い）を開き直して popup を出すと、新規ではなく編集になる。
    await target.goto(`${server.origin}/og#again`);
    const tabId2 = await tabIdOf(sw, `${server.origin}/og#again`);
    const popup2 = await openPopupFor(context, sw, extensionId, tabId2);
    await expect(popup2.locator('#form')).toHaveAttribute('data-mode', 'edit');
    await expect(popup2.locator('#title')).toHaveValue('og ページ（popup で登録）');
    await expect(popup2.locator('#notice')).toContainText('登録済み');
    expect(await listBookmarks(extPage)).toHaveLength(1);

    // 削除は 2 度押しで確かめる。
    await popup2.locator('#delete').click();
    await expect(popup2.locator('#delete')).toHaveText('もう一度押すと削除');
    expect(await listBookmarks(extPage)).toHaveLength(1);
    await popup2.locator('#delete').click();
    await expect(popup2.locator('#notice')).toHaveText('削除しました');
    await expect(popup2.locator('#form')).toHaveAttribute('data-mode', 'create');
    expect(await listBookmarks(extPage)).toHaveLength(0);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId2)).not.toContain('登録済み');
  });

  test('ショートカット（commands のハンドラを直接呼ぶ）で登録し、重複は既存を開く', async ({ context, sw, server, extPage }) => {
    const url = `${server.origin}/article/shortcut`;
    await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);

    const first = await runCommand(sw, tabId);
    expect(first.status).toBe('created');
    const list = await listBookmarks(extPage);
    expect(list).toHaveLength(1);
    expect(list[0].title).toBe('記事 shortcut');
    const thumb = await thumbInfo(extPage, list[0].id);
    expect(thumb.kind).toBe('screenshot');
    expect(closeTo(thumb.center, COLORS.page)).toBe(true);

    const second = await runCommand(sw, tabId);
    expect(second.status).toBe('exists');
    expect(second.bookmarkId).toBe(first.bookmarkId);
    expect(['popup', 'list']).toContain(second.opened);
    expect(await listBookmarks(extPage)).toHaveLength(1);
  });

  test('コンテキストメニュー（onClicked のハンドラを直接呼ぶ）で登録し、本文も保存する', async ({ context, sw, server, extPage }) => {
    const url = `${server.origin}/article/menu`;
    await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    const result = await runContextMenu(sw, tabId);
    expect(result.status).toBe('created');
    const text = await extPage.evaluate(async (id) => {
      const { PagemarkDb } = await import('/lib/db.js');
      const db = await PagemarkDb.open();
      return db.getText(id);
    }, result.bookmarkId);
    expect(text).toContain('東京タワーと富士山');
  });

  test('対象外のページ（拡張ページ）はショートカットでも登録しない', async ({ sw, extPage }) => {
    const tabId = await tabIdOf(sw, extPage.url());
    expect((await runCommand(sw, tabId)).status).toBe('unsupported');
    expect(await listBookmarks(extPage)).toHaveLength(0);
  });
});

test.describe('訪問済みバッジ', () => {
  test('バッジの数字は「○回目」と同じく今回を含めて数え、前回の日時を出す', async ({ context, sw, server, extensionId }) => {
    const url = `${server.origin}/article/visited`;
    const page = await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    const badge = () => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);

    await expect.poll(() => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId)).toContain('初めて見るページ');
    expect(await badge()).toBe('');

    await page.goto(`${server.origin}/blank`);
    await page.goto(`${url}?from=elsewhere`);
    await expect.poll(badge).toBe('2');

    await page.goto(`${server.origin}/blank`);
    await page.goto(`${url}/`);
    await expect.poll(badge).toBe('3');

    const popup = await openPopupFor(context, sw, extensionId, tabId);
    await expect(popup.locator('#visit')).toHaveAttribute('data-count', '2');
    // 前回の訪問は今日なので、バッジは濃い青に白い文字で、パネルには今回が何回目かと最初に見た日が出る。
    expect(await sw.evaluate((id) => chrome.action.getBadgeBackgroundColor({ tabId: id }), tabId)).toEqual([30, 58, 138, 255]);
    expect(await sw.evaluate((id) => chrome.action.getBadgeTextColor({ tabId: id }), tabId)).toEqual([255, 255, 255, 255]);
    await expect(popup.locator('#visit .visit-gap')).toHaveText('今日見た（3回目）');
    await expect(popup.locator('#visit')).toContainText('今回で 3 回目（前回 ');
    await expect(popup.locator('#visit')).toContainText(`最初に見た日 ${new Date().toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' })}`);
    await popup.locator('main').screenshot({ path: join(SCREENSHOT_DIR, 'popup-visited.png') });
  });

  test('ブラウザ起動直後で読み込みの通知が遅れても、今回の訪問を前回と数えない', async ({ context, sw, server }) => {
    const url = `${server.origin}/article/startup`;
    const page = await openTarget(context, url);
    const first = await tabIdOf(sw, url);
    await page.goto(`${server.origin}/blank`);

    // 起動中の Service Worker と同じく、ブラウザが訪問を記録してから数秒たって通知を受け取る状態を作る。
    await sw.evaluate(() => {
      setTimeout(() => {
        const until = Date.now() + 2500;
        while (Date.now() < until);
      }, 0);
    });
    await page.goto(url);
    await page.waitForTimeout(3000);
    const count = (tabId) => sw.evaluate(async (id) => (await globalThis.pagemark.getPageState(id)).visits.count, tabId);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), first)).toBe('2');
    expect(await count(first)).toBe(1);

    await openTarget(context, url);
    await expect.poll(() => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u })).length, url)).toBe(2);
    const second = await sw.evaluate(async ([u, id]) => (await chrome.tabs.query({ url: u })).find((t) => t.id !== id).id, [url, first]);
    await expect.poll(() => count(second)).toBe(2);
    expect(await count(first)).toBe(1);
  });

  test('開けなかったページ（エラーページ）を挟んで戻ったときも、前の訪問を数える', async ({ context, sw, server }) => {
    const url = `${server.origin}/article/after-error`;
    const page = await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    await page.goto('http://127.0.0.1:1/').catch(() => {});
    await expect.poll(() => sw.evaluate(async (id) => (await chrome.tabs.get(id)).url, tabId)).toBe('http://127.0.0.1:1/');
    await page.goto(url);
    await page.waitForTimeout(300);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('2');

    // 通知を受け取る前にもう元のページへ戻っていても、エラーページを挟んだことを見落とさない。
    await sw.evaluate(() => {
      setTimeout(() => {
        const until = Date.now() + 2500;
        while (Date.now() < until);
      }, 0);
    });
    await page.goto('http://127.0.0.1:1/').catch(() => {});
    await expect.poll(() => page.evaluate(() => location.href).catch(() => '')).toBe('chrome-error://chromewebdata/');
    await page.goto(url);
    await page.waitForTimeout(3000);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('3');
  });

  test('ソース表示を挟んで戻ったときも、前の訪問を数える', async ({ context, sw, server }) => {
    const url = `${server.origin}/article/view-source`;
    const page = await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    const badge = () => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    const count = () => sw.evaluate(async (id) => (await globalThis.pagemark.getPageState(id)).visits.count, tabId);

    await page.goto(`view-source:${url}`);
    await page.goto(url);
    await page.waitForTimeout(300);
    await expect.poll(badge).toBe('2');

    // 最新の訪問を今回とみなす推定に頼らず、戻ったときの読み込み時刻で数えていることを、別タブの訪問を後に足して確かめる。
    await page.waitForTimeout(1500);
    const other = await openTarget(context, url);
    await expect.poll(() => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u })).length, url)).toBe(2);
    expect(await count()).toBe(1);
    await other.close();

    await page.goto(`view-source:${url}?page=2`);
    await page.goto(url);
    await page.waitForTimeout(300);
    await expect.poll(badge).toBe('4');
  });

  test('起動待ちで通知がまとめて届いても、ページの移り変わりを順に記録する', async ({ context, sw, server }) => {
    const url = `${server.origin}/article/burst`;
    const page = await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    await sw.evaluate(() => {
      setTimeout(() => {
        const until = Date.now() + 2500;
        while (Date.now() < until);
      }, 0);
    });
    await page.goto(`${server.origin}/blank`);
    await page.goto(`${url}?page=2`);
    await page.waitForTimeout(3000);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('2');
  });

  test('ブラウザの履歴を消しても拡張の記録から数え、設定の「訪問の記録を消す」で確認してから消す', async ({ context, sw, server, extensionId }) => {
    const url = `${server.origin}/article/visit-log`;
    const page = await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    const badge = () => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId)).toContain('初めて見るページ');

    await sw.evaluate(() => chrome.history.deleteAll());
    await page.goto(`${server.origin}/blank`);
    await page.goto(url);
    await expect.poll(badge).toBe('2');

    const list = await openList(context, extensionId);
    await list.locator('#settings-open').click();
    await list.locator('#setting-clear-visits').click();
    await expect(list.locator('#confirm-title')).toHaveText('訪問の記録を消す');
    await list.locator('#confirm-dialog button[value="cancel"]').click();
    await page.bringToFront();
    await page.goto(`${server.origin}/blank`);
    await page.goto(url);
    await expect.poll(badge).toBe('3');

    await sw.evaluate(() => chrome.history.deleteAll());
    await list.locator('#setting-clear-visits').click();
    await list.locator('#confirm-ok').click();
    await expect(list.locator('#setting-clear-visits-message')).toHaveText('訪問の記録を消しました');
    await page.bringToFront();
    await page.goto(`${server.origin}/blank`);
    await page.goto(url);
    await page.waitForTimeout(300);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId)).toContain('初めて見るページ');
    expect(await badge()).toBe('');
  });

  test('開いたままのタブは、ブラウザの履歴が消されたり同じページを何度も開かれたりしても、今回までを前回と数えない', async ({ context, sw, server }) => {
    const url = `${server.origin}/article/visit-log-open`;
    const page = await openTarget(context, url);
    await page.goto(`${server.origin}/blank`);
    await page.goto(url);
    const tabId = await tabIdOf(sw, url);
    const count = () => sw.evaluate(async (id) => (await globalThis.pagemark.getPageState(id)).visits.count, tabId);
    await expect.poll(count).toBe(1);

    for (let i = 0; i < 7; i++) {
      const other = await openTarget(context, url);
      await page.waitForTimeout(50);
      await other.close();
    }
    await sw.evaluate(() => chrome.history.deleteAll());
    expect(await count()).toBe(1);
    await page.reload();
    await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('2');
    expect(await count()).toBe(1);
  });

  test('リロードやクエリだけの変更は今開いている分の続きとして数えない', async ({ context, sw, server }) => {
    const url = `${server.origin}/article/reload`;
    const page = await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    await page.reload();
    await page.goto(`${url}?page=2`);
    await page.reload();
    await page.goto(url);
    await page.waitForTimeout(300);
    await expect.poll(() => sw.evaluate((id) => chrome.action.getTitle({ tabId: id }), tabId)).toContain('初めて見るページ');
    expect(await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('');
  });
});

test.describe('サムネイルの優先順位（動画ページ）', () => {
  const cases = [
    ['/video/poster', 'video-poster', COLORS.poster],
    ['/video/oembed', 'oembed', COLORS.oembed],
    ['/video/og', 'og-video-image', COLORS.ogVideo],
    ['/video/frame', 'video-frame', COLORS.frame],
  ];
  for (const [path, kind, color] of cases) {
    test(`${path} → ${kind}`, async ({ context, sw, server, extPage }) => {
      const url = `${server.origin}${path}`;
      const page = await openTarget(context, url);
      if (path === '/video/frame') await page.waitForFunction(() => document.getElementById('v').currentTime > 0.2);
      const tabId = await tabIdOf(sw, url);
      const result = await runCommand(sw, tabId);
      expect(result.status).toBe('created');
      const thumb = await thumbInfo(extPage, result.bookmarkId);
      expect(thumb.kind).toBe(kind);
      expect(closeTo(thumb.center, color)).toBe(true);
    });
  }

  test('動画でないページの oEmbed（rich）と背景動画の poster は使わず og:image にする', async ({ context, sw, server, extPage }) => {
    const url = `${server.origin}/wordpress`;
    await openTarget(context, url);
    const result = await runCommand(sw, await tabIdOf(sw, url));
    const thumb = await thumbInfo(extPage, result.bookmarkId);
    expect(thumb.kind).toBe('og-image');
    expect(closeTo(thumb.center, COLORS.og)).toBe(true);
  });

  test('クロスオリジン動画は canvas が汚染されるので画面キャプチャから切り抜く', async ({ context, sw, server, extPage }) => {
    const recorder = await context.newPage();
    await recorder.goto(`${server.origin}/video/recorder`);
    await recorder.evaluate(() => window.recordVideo());
    await recorder.close();

    const url = `${server.origin}/video/tainted`;
    const page = await openTarget(context, url);
    await page.waitForFunction(() => {
      const v = document.getElementById('v');
      return v.readyState >= 2 && v.currentTime > 0.2;
    });
    const tainted = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.getContext('2d').drawImage(document.getElementById('v'), 0, 0);
      try {
        c.toDataURL();
        return false;
      } catch {
        return true;
      }
    });
    expect(tainted).toBe(true);
    const tabId = await tabIdOf(sw, url);
    const result = await runCommand(sw, tabId);
    const thumb = await thumbInfo(extPage, result.bookmarkId);
    expect(thumb.kind).toBe('video-frame');
    expect(closeTo(thumb.center, COLORS.tainted, 40)).toBe(true);
    expect(thumb.width).toBe(480);
    expect(thumb.height).toBe(270);
  });

  test('スクショが撮れないページ（非アクティブタブ）はサイトアイコンにする', async ({ context, sw, server, extPage }) => {
    const url = `${server.origin}/article/background`;
    await openTarget(context, url);
    const tabId = await tabIdOf(sw, url);
    const other = await context.newPage();
    await other.goto(`${server.origin}/blank`);
    await other.bringToFront();
    const result = await runCommand(sw, tabId);
    expect(result.status).toBe('created');
    const thumb = await thumbInfo(extPage, result.bookmarkId);
    expect(thumb.kind).toBe('favicon');
  });
});
