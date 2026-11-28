import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { test, expect, tabIdOf, seedBookmarks, listBookmarks, openList, openWindowWith, openSidePanel, SCREENSHOT_DIR } from './support/fixtures.js';

const badgeOf = (sw, tabId) =>
  sw.evaluate(async (id) => ({
    text: await chrome.action.getBadgeText({ tabId: id }),
    color: await chrome.action.getBadgeBackgroundColor({ tabId: id }),
    title: await chrome.action.getTitle({ tabId: id }),
  }), tabId);

const toggleBy = (sw, how, tabId) =>
  sw.evaluate(async ({ how, id }) => {
    const tab = await chrome.tabs.get(id);
    return how === 'command'
      ? globalThis.pagemark.onCommand('toggle-dismissed', tab)
      : globalThis.pagemark.onMenuClicked({ menuItemId: 'pagemark-dismiss' }, tab);
  }, { how, id: tabId });

const dismissedKeys = (sw) => sw.evaluate(async () => Object.keys((await chrome.storage.local.get('dismissed')).dismissed ?? {}));

test('ショートカットと右クリックで×を付け外しし、ブックマーク済みでもバッジは灰色の×を優先する', async ({ context, sw, server, extPage }) => {
  const url = `${server.origin}/article/gone`;
  await seedBookmarks(extPage, { bookmarks: [{ url, title: '登録済みの記事' }] });
  const page = await context.newPage();
  await page.goto(`${url}?from=top#c`);
  const tabId = await tabIdOf(sw, `${url}?from=top#c`);
  await expect.poll(async () => (await badgeOf(sw, tabId)).title).toContain('登録済み');

  expect(await toggleBy(sw, 'command', tabId)).toMatchObject({ status: 'ok', dismissed: true });
  await expect.poll(async () => (await badgeOf(sw, tabId)).text).toBe('×');
  const badge = await badgeOf(sw, tabId);
  expect(badge.color).toEqual([107, 114, 128, 255]);
  expect(badge.title).toMatch(/×を付けたページです（\d{4}\/\d{2}\/\d{2} に付けました）/);
  expect(badge.title).toContain('登録済み');
  expect(await dismissedKeys(sw)).toEqual([url]);
  // ×を付けてもブックマークはそのまま残る。
  expect(await listBookmarks(extPage)).toHaveLength(1);

  // ? と # を変えた同じページで右クリックしても、同じ×を外す。
  await page.goto(`${url}/?other=1`);
  const again = await tabIdOf(sw, `${url}/?other=1`);
  await expect.poll(async () => (await badgeOf(sw, again)).text).toBe('×');
  expect(await toggleBy(sw, 'menu', again)).toMatchObject({ status: 'ok', dismissed: false });
  await expect.poll(async () => (await badgeOf(sw, again)).text).not.toBe('×');
  expect(await dismissedKeys(sw)).toEqual([]);
});

test('サイドパネルの「このページ」で×を付け外しし、付けた日付を出す', async ({ context, sw, server, extensionId }) => {
  const url = `${server.origin}/article/panel`;
  const { windowId, tabIds } = await openWindowWith(sw, [url]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-page').click();
  const toggle = panel.locator('#dismiss-toggle');
  await expect(toggle).toHaveText('× もう見ない');
  await expect(panel.locator('#dismissed-note')).toBeHidden();

  await toggle.click();
  await expect(toggle).toHaveText('× を外す');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('#dismissed-note')).toHaveText(/^×を付けたページです（\d{4}\/\d{2}\/\d{2} に付けました）$/);
  await expect.poll(async () => (await badgeOf(sw, tabIds[0])).text).toBe('×');
  await panel.locator('#panel-page').screenshot({ path: join(SCREENSHOT_DIR, 'sidepanel-dismissed.png') });

  // ショートカットで外しても、パネルの表示が追いつく。
  await toggleBy(sw, 'command', tabIds[0]);
  await expect(toggle).toHaveText('× もう見ない');
  await expect(panel.locator('#dismissed-note')).toBeHidden();

  // 「隠す」はこのサイトだけに付き、ほかの設定は変えない。
  await panel.locator('#hide-site').check();
  await expect.poll(() => sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings)).toMatchObject({
    toolbarOpens: 'sidepanel',
    hideDismissedHosts: ['127.0.0.1'],
  });
  await panel.locator('#hide-site').uncheck();
  await expect.poll(() => sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings.hideDismissedHosts)).toEqual([]);
});

test.describe('ほかのページのリンク', () => {
  async function dismiss(sw, url) {
    await sw.evaluate((u) => chrome.storage.local.set({ dismissed: { [u]: { url: u, title: '消したい記事', at: Date.now() } } }), url);
  }

  const dimmed = (page) => page.locator('a[data-pagemark-dismissed]').evaluateAll((els) => els.map((e) => e.id || e.textContent));

  test('×のページへのリンクを、レイアウトを変えずに薄くし、後から足されたリンクにも当てる', async ({ context, sw, server }) => {
    await dismiss(sw, `${server.origin}/article/gone`);
    const page = await context.newPage();
    await page.goto(`${server.origin}/links`);
    await expect.poll(() => dimmed(page)).toEqual(['nav-link', 'row-link', 'card-link', 'big-link', 'para-link']);
    expect(await page.locator('#row-link').evaluate((a) => getComputedStyle(a).opacity)).toBe('0.4');
    expect(await page.locator('#keep-link').evaluate((a) => getComputedStyle(a).opacity)).toBe('1');
    // 薄くするだけなら、どの項目も隠れない。
    await expect(page.locator('#row-gone')).toBeVisible();
    await expect(page.locator('pagemark-hidden-note')).toHaveCount(0);

    await page.evaluate(() => {
      const li = document.createElement('li');
      li.innerHTML = '<a id="late-link" href="/article/gone">後から出た記事</a>';
      document.querySelector('#feed').append(li);
    });
    await expect(page.locator('#late-link')).toHaveAttribute('data-pagemark-dismissed', '');

    // ×を外すと元の表示に戻る。
    await sw.evaluate(() => chrome.storage.local.set({ dismissed: {} }));
    await expect.poll(() => dimmed(page)).toEqual([]);
  });

  test('「隠す」にしたサイトでは行やカードごと隠し、広すぎる枠やメニューは薄くするだけにとどめ、隅から一時的に表示し直せる', async ({ context, sw, server, extPage }) => {
    await dismiss(sw, `${server.origin}/article/gone`);
    await extPage.evaluate(async () => {
      const { setHideDismissedOn } = await import('/lib/settings.js');
      await setHideDismissedOn('127.0.0.1', true);
    });
    const page = await context.newPage();
    await page.goto(`${server.origin}/links`);
    await expect(page.locator('#row-gone')).toBeHidden();
    await expect(page.locator('#card-gone')).toBeHidden();
    await expect(page.locator('#row-keep')).toBeVisible();
    // 別のページへのリンクが多い行、メニュー、本文の段落は隠さずに薄くする。
    for (const id of ['#big-row', '#nav-item', '#para']) await expect(page.locator(id)).toBeVisible();
    await expect(page.locator('#big-link')).toHaveAttribute('data-pagemark-dismissed', '');

    const note = page.locator('pagemark-hidden-note');
    await expect(note.locator('.text')).toHaveText('×で 2 件隠しています');

    await page.evaluate(() => {
      const li = document.createElement('li');
      li.id = 'late-row';
      li.innerHTML = '<a href="/article/gone?page=2">後から出た記事</a>';
      document.querySelector('#feed').append(li);
    });
    await expect(page.locator('#late-row')).toBeHidden();
    await expect(note.locator('.text')).toHaveText('×で 3 件隠しています');

    // 使い回された行のリンクが×と関係ないページへ差し替わったら、行を隠すのをやめる。
    await page.evaluate(() => document.querySelector('#late-row a').setAttribute('href', '/article/fresh'));
    await expect(page.locator('#late-row')).toBeVisible();
    await expect(note.locator('.text')).toHaveText('×で 2 件隠しています');
    // 中身ごと入れ替わった行も同じ。
    await page.evaluate(() => {
      const li = document.querySelector('#late-row');
      li.innerHTML = '<a href="/article/gone">また×の記事</a>';
    });
    await expect(page.locator('#late-row')).toBeHidden();
    await page.evaluate(() => {
      document.querySelector('#late-row').innerHTML = '<a href="/article/other">別の記事</a>';
    });
    await expect(page.locator('#late-row')).toBeVisible();
    await page.evaluate(() => {
      document.querySelector('#late-row').innerHTML = '<a href="/article/gone?page=2">後から出た記事</a>';
    });
    await expect(page.locator('#late-row')).toBeHidden();
    // 隠した行に後からほかのページへのリンクが増えて広すぎる枠になったら、隠すのをやめて薄くするだけにする。
    await page.evaluate(() => {
      const li = document.querySelector('#late-row');
      for (let i = 0; i < 6; i++) li.insertAdjacentHTML('beforeend', ` <a href="/other/late-${i}">他</a>`);
    });
    await expect(page.locator('#late-row')).toBeVisible();
    await expect(page.locator('#late-row a').first()).toHaveAttribute('data-pagemark-dismissed', '');
    await page.evaluate(() => {
      document.querySelector('#late-row').innerHTML = '<a href="/article/gone?page=2">後から出た記事</a>';
    });
    await expect(page.locator('#late-row')).toBeHidden();

    await note.locator('button').click();
    await expect(page.locator('#row-gone')).toBeVisible();
    await expect(note.locator('.text')).toHaveText('×の 3 件を表示中');
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'links-hidden-revealed.png') });
    await note.locator('button').click();
    await expect(page.locator('#row-gone')).toBeHidden();

    // サイトの「隠す」を切ると、薄くするだけに戻る。
    await extPage.evaluate(async () => {
      const { setHideDismissedOn } = await import('/lib/settings.js');
      await setHideDismissedOn('127.0.0.1', false);
    });
    await expect(page.locator('#row-gone')).toBeVisible();
    await expect(note).toHaveCount(0);
    await expect(page.locator('#row-link')).toHaveAttribute('data-pagemark-dismissed', '');
  });
});

test('隠す範囲の推定：一覧の 1 項目らしい要素を選び、広すぎるときは隠さない', async ({ extPage }) => {
  const result = await extPage.evaluate(async () => {
    const { hideScopeFor, MAX_OTHER_LINKS } = await import('/lib/link-dim.js');
    const { normalizeUrl } = await import('/lib/url.js');
    const gone = 'https://news.example/gone';
    const judge = { keys: new Set([gone]), pageKey: 'https://news.example/', keyOf: normalizeUrl };
    const others = (n) => Array.from({ length: n }, (_, i) => `<a href="https://news.example/o${i}">o</a>`).join('');
    document.body.innerHTML = `
      <main>
        <ul><li id="li"><div><a id="a1" href="${gone}?x">x</a></div>${others(MAX_OTHER_LINKS)}</li></ul>
        <ul><li id="wide"><a id="a2" href="${gone}">x</a>${others(MAX_OTHER_LINKS + 1)}</li></ul>
        <div role="listitem" id="role"><a id="a3" href="${gone}">x</a></div>
        <div class="search-result" id="cls"><h3><a id="a4" href="${gone}">x</a></h3></div>
        <div class="cardboard" id="nocls"><a id="a5" href="${gone}">x</a></div>
        <article id="art"><a id="a6" href="${gone}">x</a></article>
        <a class="card" id="a7" href="${gone}">x</a>
        <nav><ul><li><a id="a8" href="${gone}">x</a></li></ul></nav>
        <ul><li id="dupes"><a id="a9" href="${gone}">x</a><a href="${gone}#c">c</a><a href="https://news.example/#top">top</a></li></ul>
        <ytd-rich-item-renderer id="yt"><div><a id="a10" href="${gone}">x</a></div></ytd-rich-item-renderer>
      </main>`;
    const scope = (id, rule = null) => hideScopeFor(document.getElementById(id), { ...judge, rule })?.id ?? null;
    return {
      li: scope('a1'),
      wide: scope('a2'),
      role: scope('a3'),
      cls: scope('a4'),
      nocls: scope('a5'),
      art: scope('a6'),
      self: scope('a7'),
      nav: scope('a8'),
      dupes: scope('a9'),
      ytGuess: scope('a10'),
      ytRule: scope('a10', { scope: 'ytd-rich-item-renderer' }),
      off: scope('a1', { hide: false }),
    };
  });
  expect(result).toEqual({
    li: 'li',
    wide: null,
    role: 'role',
    cls: 'cls',
    nocls: null,
    art: 'art',
    self: 'a7',
    nav: null,
    dupes: 'dupes',
    ytGuess: null,
    ytRule: 'yt',
    off: null,
  });
});

test('一覧ページで×を付けたページを見られ、そこから外せる', async ({ context, sw, server, extensionId }) => {
  const a = `${server.origin}/article/a`;
  const b = `${server.origin}/article/b`;
  await sw.evaluate(({ a, b }) => chrome.storage.local.set({
    dismissed: { [a]: { url: a, title: '記事 A', at: Date.now() - 1000 }, [b]: { url: b, title: '記事 B', at: Date.now() } },
  }), { a, b });
  const page = await openList(context, extensionId);
  await expect(page.locator('#dismissed-count')).toHaveText('2');
  await page.locator('#dismissed-open').click();
  const rows = page.locator('#dismissed-list li');
  await expect(rows.locator('a')).toHaveText(['記事 B', '記事 A']);
  await expect(rows.first()).toContainText('に付けました');
  await page.locator('#dismissed-dialog').screenshot({ path: join(SCREENSHOT_DIR, 'list-dismissed.png') });

  await rows.filter({ hasText: '記事 B' }).locator('.dismissed-remove').click();
  await expect(rows.locator('a')).toHaveText(['記事 A']);
  await expect(page.locator('#dismissed-count')).toHaveText('1');
  expect(await dismissedKeys(sw)).toEqual([a]);
});

test('一覧ページの書き出し・読み込みで×の一覧とサイト別の「隠す」が往復し、×の無い古いファイルでは手元の×を残す', async ({ context, sw, extensionId }, testInfo) => {
  const a = 'https://gone.example/a';
  await sw.evaluate((a) => chrome.storage.local.set({
    dismissed: { [a]: { url: a, title: '記事 A', at: 1000 } },
    settings: { backupIntervalHours: 24, backupKeep: 7, toolbarOpens: 'sidepanel', hideDismissedHosts: ['news.example'] },
  }), a);
  const page = await openList(context, extensionId);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export').click()]);
  const path = await download.path();
  const json = JSON.parse(await readFile(path, 'utf8'));
  expect(json.dismissed).toEqual([{ url: a, title: '記事 A', at: 1000 }]);
  expect(json.settings.hideDismissedHosts).toEqual(['news.example']);

  await sw.evaluate(() => chrome.storage.local.set({ dismissed: {}, settings: {} }));
  await page.locator('#import-file').setInputFiles(path);
  await expect(page.locator('#import-summary')).toContainText('×のページ 1 件');
  await page.locator('#import-dialog input[value="replace"]').check();
  await page.locator('#import-dialog button[value="ok"]').click();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#status')).toContainText('件を読み込みました');
  await expect(page.locator('#dismissed-count')).toHaveText('1');
  expect(await dismissedKeys(sw)).toEqual([a]);
  expect(await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings.hideDismissedHosts)).toEqual(['news.example']);

  const old = { ...json, version: 2 };
  delete old.dismissed;
  const oldPath = testInfo.outputPath('old.json');
  await writeFile(oldPath, JSON.stringify(old));
  await page.locator('#import-file').setInputFiles(oldPath);
  await expect(page.locator('#import-summary')).not.toContainText('×のページ');
  await page.locator('#import-dialog input[value="replace"]').check();
  await page.locator('#import-dialog button[value="ok"]').click();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#status')).toContainText('件を読み込みました');
  expect(await dismissedKeys(sw)).toEqual([a]);
});
