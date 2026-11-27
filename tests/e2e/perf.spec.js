import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, openList, SCREENSHOT_DIR } from './support/fixtures.js';

const COUNT = 3000;

test(`${COUNT.toLocaleString()} 件でも一覧の表示・スクロール・検索が軽い`, async ({ context, extensionId, extPage }) => {
  test.setTimeout(300_000);
  const seedMs = await extPage.evaluate(async (count) => {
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
