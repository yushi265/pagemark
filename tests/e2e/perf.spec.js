import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, openList, openWindowWith, openSidePanel, SCREENSHOT_DIR } from './support/fixtures.js';

const COUNT = 3000;

function seed(extPage) {
  return extPage.evaluate(async (count) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const colors = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];
    const thumbs = [];
    for (const color of colors) {
      const c = new OffscreenCanvas(480, 270);
      const ctx = c.getContext('2d');
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 480, 270);
      thumbs.push(await c.convertToBlob({ type: 'image/webp' }));
    }
    const words = ['東京', '大阪', '料理', '旅行', 'プログラミング', 'JavaScript', 'カメラ', '音楽', '映画', '読書', '健康', '経済'];
    const started = performance.now();
    const folder = await db.createFolder({ name: '大量' });
    for (let i = 0; i < count; i++) {
      const w = words[i % words.length];
      // 1 割は上限近い大きな本文にして、検索で本文を読み直す最悪の場合も測る。
      const repeat = i % 10 === 0 ? 3600 : 60;
      const text = `${w}についての記事 ${i}。`.repeat(repeat) + `固有語${i}番`;
      const rec = await db.addBookmark(
        { url: `https://site${i % 50}.example/articles/${i}`, title: `${w} の記事 #${i}`, folderId: i % 3 === 0 ? folder.id : null, favorite: i % 10 === 0, createdAt: Date.now() - i * 60_000 },
        { text, thumb: { blob: thumbs[i % thumbs.length], kind: 'og-image', width: 480, height: 270 } },
      );
      await db.putLinkCheck(rec.id, { state: 'ok', status: 200, method: 'HEAD', checkedAt: Date.now() });
    }
    db.close();
    return performance.now() - started;
  }, COUNT);
}

test(`${COUNT.toLocaleString()} 件でも一覧の表示・スクロール・検索が軽い`, async ({ context, extensionId, extPage }) => {
  test.setTimeout(300_000);
  const seedMs = await seed(extPage);

  const t0 = Date.now();
  const page = await openList(context, extensionId);
  await expect(page.locator('#status')).toHaveText(`${COUNT.toLocaleString()} 件`);
  await page.locator('.card img.cover').first().waitFor();
  const openMs = Date.now() - t0;
  const renderedCards = await page.locator('.card').count();

  const scroll = await page.evaluate(async () => {
    const grid = document.getElementById('grid');
    const frames = [];
    let last = performance.now();
    let running = true;
    const tick = (now) => {
      frames.push(now - last);
      last = now;
      if (running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const started = performance.now();
    const step = grid.clientHeight / 2;
    while (grid.scrollTop + grid.clientHeight < grid.scrollHeight - 1) {
      grid.scrollTop += step;
      await new Promise((r) => requestAnimationFrame(() => r()));
    }
    const totalMs = performance.now() - started;
    running = false;
    const sorted = frames.slice(1).sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    return {
      steps: frames.length,
      totalMs,
      frameP50: pct(0.5),
      frameP95: pct(0.95),
      frameMax: sorted[sorted.length - 1],
      maxCardsInDom: document.querySelectorAll('.card').length,
    };
  });
  await expect(page.locator('.card .title').last()).toContainText('#2');
  await page.locator('.card img.cover').last().waitFor();
  await page.screenshot({ path: join(SCREENSHOT_DIR, 'list-3000.png') });

  const searchStarted = Date.now();
  await page.locator('#search').fill('固有語2999番');
  await expect(page.locator('.card .title')).toHaveText(['経済 の記事 #2999']);
  const searchUiMs = Date.now() - searchStarted;
  const searchWorkerMs = Number(await page.locator('body').getAttribute('data-search-ms'));
  await page.locator('#search').fill('東京');
  await expect(page.locator('#status')).toHaveText('250 件（全フォルダから検索）');
  const broadSearchMs = Number(await page.locator('body').getAttribute('data-search-ms'));
  await page.locator('#search').fill('についての記事');
  await expect(page.locator('#status')).toHaveText(`${COUNT.toLocaleString()} 件（全フォルダから検索）`, { timeout: 30_000 });
  const worstSearchMs = Number(await page.locator('body').getAttribute('data-search-ms'));

  const result = {
    count: COUNT,
    seedMs: Math.round(seedMs),
    openToFirstThumbMs: openMs,
    renderedCardsInitially: renderedCards,
    scrollFullListMs: Math.round(scroll.totalMs),
    scrollSteps: scroll.steps,
    frameP50Ms: Math.round(scroll.frameP50 * 10) / 10,
    frameP95Ms: Math.round(scroll.frameP95 * 10) / 10,
    frameMaxMs: Math.round(scroll.frameMax * 10) / 10,
    maxCardsInDom: scroll.maxCardsInDom,
    searchRareTermUiMs: searchUiMs,
    searchRareTermWorkerMs: searchWorkerMs,
    searchCommonTermWorkerMs: broadSearchMs,
    searchAllMatchLongTermWorkerMs: worstSearchMs,
  };
  console.log(JSON.stringify(result, null, 2));
  await mkdir('test-results', { recursive: true });
  await writeFile(join('test-results', 'perf-3000.json'), JSON.stringify(result, null, 2));
  expect(renderedCards).toBeLessThan(60);
  expect(openMs).toBeLessThan(3000);
  expect(scroll.frameP95).toBeLessThan(50);
});

test(`${COUNT.toLocaleString()} 件でもサイドパネルのカードは見える分のサムネイルだけを読み、スクロールが軽い`, async ({ context, sw, extensionId, extPage, server }) => {
  test.setTimeout(300_000);
  await seed(extPage);
  const { windowId } = await openWindowWith(sw, [`${server.origin}/blank`]);
  // 解放されずに残っている blob URL の数を、パネルの中から数えられるようにする。
  await context.addInitScript(() => {
    let live = 0;
    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.createObjectURL = (blob) => {
      live++;
      return create(blob);
    };
    URL.revokeObjectURL = (url) => {
      live--;
      revoke(url);
    };
    globalThis.liveBlobUrls = () => live;
  });
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  const t0 = Date.now();
  await panel.locator('#tab-bookmarks').click();
  await expect(panel.locator('#sp-count')).toHaveText(`${COUNT.toLocaleString()} 件`);
  await panel.locator('.sp-card img.cover').first().waitFor();
  const firstThumbMs = Date.now() - t0;
  const loadedInitially = await panel.locator('.sp-card img[src^="blob:"]').count();

  // 「さらに表示」を押し切って全件をカードにしてから、先頭から末尾までスクロールする。押すたびの描き足しの重さも測る。
  const moreClickMs = await panel.evaluate(async () => {
    const more = document.getElementById('sp-more');
    const times = [];
    while (!more.hidden) {
      const started = performance.now();
      more.click();
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      times.push(performance.now() - started);
    }
    return Math.max(...times);
  });
  await expect(panel.locator('.sp-card')).toHaveCount(COUNT);
  const scroll = await panel.evaluate(async () => {
    const frames = [];
    let last = performance.now();
    let running = true;
    const tick = (now) => {
      frames.push(now - last);
      last = now;
      if (running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const root = document.scrollingElement;
    root.scrollTop = 0;
    const step = innerHeight / 2;
    while (root.scrollTop + innerHeight < root.scrollHeight - 1) {
      root.scrollTop += step;
      await new Promise((r) => requestAnimationFrame(() => r()));
    }
    running = false;
    const sorted = frames.slice(1).sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    return { steps: frames.length, frameP50: pct(0.5), frameP95: pct(0.95) };
  });
  const last = panel.locator('.sp-card').last();
  await expect(last.locator('img')).toHaveAttribute('src', /^blob:/);
  const loadedAfterScroll = await panel.locator('.sp-card img[src^="blob:"]').count();
  const liveBlobUrls = await panel.evaluate(() => globalThis.liveBlobUrls());
  // 画面から離れて外したサムネイルも、戻ってくれば付け直される。
  await panel.evaluate(() => document.scrollingElement.scrollTo(0, 0));
  await expect(panel.locator('.sp-card').first().locator('img')).toHaveAttribute('src', /^blob:/);

  const result = {
    count: COUNT,
    sidepanelOpenToFirstThumbMs: firstThumbMs,
    thumbsLoadedInitially: loadedInitially,
    moreClickMaxMs: Math.round(moreClickMs),
    scrollSteps: scroll.steps,
    frameP50Ms: Math.round(scroll.frameP50 * 10) / 10,
    frameP95Ms: Math.round(scroll.frameP95 * 10) / 10,
    thumbsShownAfterFullScroll: loadedAfterScroll,
    liveBlobUrlsAfterFullScroll: liveBlobUrls,
  };
  console.log(JSON.stringify(result, null, 2));
  await mkdir('test-results', { recursive: true });
  await writeFile(join('test-results', 'perf-3000-sidepanel.json'), JSON.stringify(result, null, 2));
  expect(firstThumbMs).toBeLessThan(3000);
  expect(loadedInitially).toBeLessThan(15);
  expect(moreClickMs).toBeLessThan(500);
  expect(scroll.frameP95).toBeLessThan(50);
  expect(loadedAfterScroll).toBeLessThan(15);
  expect(liveBlobUrls).toBeLessThanOrEqual(300);
});
