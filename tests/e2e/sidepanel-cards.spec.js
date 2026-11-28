import { join } from 'node:path';
import { test, expect, seedBookmarks, openWindowWith, openSidePanel, SCREENSHOT_DIR } from './support/fixtures.js';

const fresh = () => ({ state: 'ok', status: 200, method: 'HEAD', checkedAt: Date.now() });
const COLORS = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];

function sample() {
  return {
    folders: [{ name: '料理' }, { name: '旅行' }],
    bookmarks: [
      { title: 'カレーの作り方', url: 'https://cook.example/curry', folder: '料理', tags: ['スパイス', '夕飯'], favorite: true, color: COLORS[0], createdAt: Date.now() - 6e6, linkCheck: fresh() },
      { title: '麻婆豆腐', url: 'https://cook.example/mabo', folder: '料理', tags: ['スパイス'], color: COLORS[1], createdAt: Date.now() - 5e6, linkCheck: fresh() },
      { title: 'インドの旅', url: 'https://travel.example/india', folder: '旅行', tags: ['スパイス'], favorite: true, color: COLORS[3], createdAt: Date.now() - 4e6, linkCheck: fresh() },
      { title: '京都の紅葉と寺めぐり、混まない時間に回るための一日の歩き方', url: 'https://travel.example/kyoto', folder: '旅行', tags: ['秋'], color: COLORS[2], createdAt: Date.now() - 3e6, linkCheck: fresh() },
      { title: '料理動画のまとめ', url: 'https://video.example/cooking', folder: '料理', tags: ['動画'], color: COLORS[4], createdAt: Date.now() - 2e6, linkCheck: fresh() },
      { title: 'タグなし', url: 'https://memo.example/', createdAt: Date.now() - 1e6, linkCheck: fresh() },
    ],
  };
}

async function addVideo(extPage, bookmarkId, status) {
  return extPage.evaluate(async ({ bookmarkId, status }) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const video = await db.addVideo({ bookmarkId, sourceUrl: 'https://cdn.example/a.m3u8', kind: 'hls', filename: 'a.mp4' });
    await db.idb.put('videos', { ...video, status, progress: status === 'running' ? 0 : 1, duration: 95 });
    db.close();
    return video.id;
  }, { bookmarkId, status });
}

// openSidePanel の小さなウィンドウでは 900px まで広げた列数を確かめられないので、大きな既定のウィンドウのタブで開く
// （追う対象のウィンドウとは別なのは同じ）。headless の画面は高さ 610px ほどしかなく、それより高く撮るとはみ出した分の絵が崩れる。
async function openWidePanel(context, extensionId, windowId) {
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 360, height: 560 });
  await panel.goto(`chrome-extension://${extensionId}/sidepanel/sidepanel.html?windowId=${windowId}`);
  await panel.waitForSelector('body[data-ready="true"]');
  return panel;
}

async function openBookmarks(context, sw, extensionId, server, { wide = false } = {}) {
  const { windowId } = await openWindowWith(sw, [`${server.origin}/blank`]);
  const panel = wide ? await openWidePanel(context, extensionId, windowId) : await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-bookmarks').click();
  return panel;
}

// 上端がそろっている先頭の行に、カードが何枚並んでいるか。
const columns = (panel) =>
  panel.locator('.sp-card').evaluateAll((cards) => {
    const top = cards[0].getBoundingClientRect().top;
    return cards.filter((c) => Math.abs(c.getBoundingClientRect().top - top) < 1).length;
  });

test('サイドパネル：ブックマークは最初カードで出て、カード／リストの選択を次に開いたときも覚えている', async ({ context, sw, extensionId, extPage, server }) => {
  await seedBookmarks(extPage, sample());
  let panel = await openBookmarks(context, sw, extensionId, server);
  await expect(panel.locator('#sp-view-card')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.sp-card')).toHaveCount(6);
  const curry = panel.locator('.sp-card', { hasText: 'カレーの作り方' });
  await expect(curry.locator('.sp-sub')).toHaveText('cook.example');
  await expect(curry.locator('.sp-tags')).toHaveText('#スパイス#夕飯');
  await expect(curry.locator('.star-toggle')).toHaveAttribute('aria-pressed', 'true');

  await panel.locator('#sp-view-list').click();
  await expect(panel.locator('#sp-view-list')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.sp-card')).toHaveCount(0);
  await expect(panel.locator('.sp-item')).toHaveCount(6);
  await panel.close();

  panel = await openBookmarks(context, sw, extensionId, server);
  await expect(panel.locator('#sp-view-list')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.sp-item')).toHaveCount(6);
  await expect(panel.locator('.sp-card')).toHaveCount(0);
  await panel.locator('#sp-view-card').click();
  await expect(panel.locator('.sp-card')).toHaveCount(6);
  await panel.close();

  panel = await openBookmarks(context, sw, extensionId, server);
  await expect(panel.locator('.sp-card')).toHaveCount(6);
});

test('サイドパネル：カードでも検索・絞り込み・星・開く操作がそのまま使える', async ({ context, sw, extensionId, extPage, server }) => {
  const { ids } = await seedBookmarks(extPage, sample());
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/blank`]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-bookmarks').click();
  const titles = () => panel.locator('.sp-card .sp-title').allTextContents();

  await panel.locator('#sp-tag').selectOption({ label: '#スパイス' });
  await panel.locator('#sp-folder').selectOption({ label: '料理' });
  await expect.poll(titles).toEqual(['麻婆豆腐', 'カレーの作り方']);
  await panel.locator('#sp-fav').click();
  await expect.poll(titles).toEqual(['カレーの作り方']);
  await panel.locator('#sp-fav').click();
  await panel.locator('#sp-tag').selectOption({ label: 'すべてのタグ' });
  await panel.locator('#sp-folder').selectOption({ label: 'すべてのフォルダ' });
  await panel.locator('#sp-search').fill('紅葉');
  await expect.poll(titles).toEqual(['京都の紅葉と寺めぐり、混まない時間に回るための一日の歩き方']);
  await panel.locator('#sp-search').fill('');
  await expect(panel.locator('.sp-card')).toHaveCount(6);

  const mabo = panel.locator('.sp-card', { hasText: '麻婆豆腐' });
  await mabo.locator('.star-toggle').click();
  await expect(panel.locator('.sp-card', { hasText: '麻婆豆腐' }).locator('.star-toggle')).toHaveAttribute('aria-pressed', 'true');
  const favorite = await extPage.evaluate(async (id) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const bm = await db.getBookmark(id);
    db.close();
    return bm.favorite;
  }, ids['麻婆豆腐']);
  expect(favorite).toBe(true);

  // サムネイルを押しても、パネルではなく今のタブで開く。
  await panel.locator('.sp-card', { hasText: 'タグなし' }).locator('.sp-thumb').click();
  await expect.poll(() => sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.pendingUrl || t.url), tabIds[0])).toBe('https://memo.example/');
  expect(panel.url()).toContain('/sidepanel/sidepanel.html');
});

test('サイドパネル：カードの列数はパネルの幅に合わせて 1・2・3 列に変わる', async ({ context, sw, extensionId, extPage, server }) => {
  const { ids } = await seedBookmarks(extPage, sample());
  await addVideo(extPage, ids['料理動画のまとめ'], 'done');
  const panel = await openBookmarks(context, sw, extensionId, server, { wide: true });
  await expect(panel.locator('.sp-video')).toHaveCount(1);

  for (const [width, expected] of [[320, 1], [600, 2], [900, 3]]) {
    await panel.setViewportSize({ width, height: 560 });
    await expect.poll(() => columns(panel)).toBe(expected);
  }
  // headless ではビューポートを変えたあと sticky なフッターに古い絵が残って写るので、撮る前に開き直す。
  for (const [width, name] of [[360, 'narrow'], [900, 'wide']]) {
    await panel.setViewportSize({ width, height: 560 });
    await panel.reload();
    await panel.waitForSelector('body[data-ready="true"]');
    await panel.mouse.move(0, 0);
    await expect(panel.locator('.sp-card img.cover').first()).toBeVisible();
    await panel.screenshot({ path: join(SCREENSHOT_DIR, `sidepanel-cards-${name}.png`) });
  }
});

test('サイドパネル：動画のあるページのカードにだけ ▶ の印が付き、保存が進むと印も変わる', async ({ context, sw, extensionId, extPage, server }) => {
  const { ids } = await seedBookmarks(extPage, sample());
  await addVideo(extPage, ids['料理動画のまとめ'], 'done');
  const panel = await openBookmarks(context, sw, extensionId, server);
  const mark = panel.locator('.sp-card', { hasText: '料理動画のまとめ' }).locator('.sp-video');
  await expect(mark).toHaveText('▶');
  await expect(mark).toHaveAttribute('title', '🎞 1:35');
  await expect(panel.locator('.sp-video')).toHaveCount(1);

  // 別の画面で保存が始まったら、開き直さなくても印が付く。
  await addVideo(extPage, ids['麻婆豆腐'], 'failed');
  await extPage.evaluate(() => chrome.runtime.sendMessage({ type: 'videosChanged' }));
  const failed = panel.locator('.sp-card', { hasText: '麻婆豆腐' }).locator('.sp-video');
  await expect(failed).toHaveText('▶');
  await expect(failed).toHaveClass(/failed/);
  await expect(panel.locator('.sp-video')).toHaveCount(2);

  // 保存の進み具合は、一覧を描き直さずに印の文言だけ変わる。
  const videoId = await addVideo(extPage, ids['インドの旅'], 'running');
  await extPage.evaluate(() => chrome.runtime.sendMessage({ type: 'videosChanged' }));
  const running = panel.locator('.sp-card', { hasText: 'インドの旅' }).locator('.sp-video');
  await expect(running).toHaveAttribute('title', '🎞 保存中 0%');
  await expect(running).toHaveClass(/active/);
  await extPage.evaluate((id) => chrome.runtime.sendMessage({ type: 'video:progress', id, progress: 0.42 }), videoId);
  await expect(running).toHaveAttribute('title', '🎞 保存中 42%');
});

test('サイドパネル：カードのサムネイルは画面に近づいたものだけ読み、無いものはサイトのアイコンで代わりにする', async ({ context, sw, extensionId, extPage, server }) => {
  const count = 60;
  await seedBookmarks(extPage, {
    bookmarks: [
      ...Array.from({ length: count }, (_, i) => ({
        title: `記事 ${i}`,
        url: `https://site${i}.example/`,
        color: COLORS[i % COLORS.length],
        createdAt: Date.now() - (i + 10) * 60_000,
        linkCheck: fresh(),
      })),
      { title: '画像なし', url: 'https://noimage.example/', createdAt: Date.now(), linkCheck: fresh() },
    ],
  });
  const panel = await openBookmarks(context, sw, extensionId, server);
  await expect(panel.locator('.sp-card')).toHaveCount(count + 1);
  await expect(panel.locator('.sp-card', { hasText: '画像なし' }).locator('img')).toHaveClass('icon');
  await expect(panel.locator('.sp-card', { hasText: '画像なし' }).locator('img')).toHaveAttribute('src', /_favicon/);
  await expect(panel.locator('.sp-card', { hasText: '記事 0' }).locator('img')).toHaveClass('cover');

  const loaded = () => panel.locator('.sp-card img[src^="blob:"]').count();
  const initially = await loaded();
  expect(initially).toBeGreaterThan(0);
  expect(initially).toBeLessThan(15);
  const last = panel.locator('.sp-card', { hasText: `記事 ${count - 1}` });
  await expect(last.locator('img')).not.toHaveAttribute('src', /.+/);

  await last.scrollIntoViewIfNeeded();
  await expect(last.locator('img')).toHaveAttribute('src', /^blob:/);
  expect(await loaded()).toBeLessThan(count);
  // 画面から離れたカードは絵を外し、戻ってきたら付け直す。
  const first = panel.locator('.sp-card', { hasText: /^記事 0/ });
  await expect(first.locator('img')).not.toHaveAttribute('src', /.+/);
  await first.scrollIntoViewIfNeeded();
  await expect(first.locator('img')).toHaveAttribute('src', /^blob:/);
});
