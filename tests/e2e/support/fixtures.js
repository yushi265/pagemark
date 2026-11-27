import { test as base, chromium, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startServers } from './server.js';

export const EXTENSION_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'extension');
export const SCREENSHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'screenshots');

export const test = base.extend({
  // eslint-disable-next-line no-empty-pattern
  server: [async ({}, use) => {
    const server = await startServers();
    await use(server);
    await server.close();
  }, { scope: 'worker' }],

  // eslint-disable-next-line no-empty-pattern
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      viewport: { width: 1280, height: 800 },
      args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
    });
    await use(context);
    await context.close();
  },

  sw: async ({ context }, use) => {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker');
    await sw.evaluate(() => new Promise((resolve) => {
      const tick = () => (globalThis.pagemark ? resolve() : setTimeout(tick, 20));
      tick();
    }));
    await use(sw);
  },

  extensionId: async ({ sw }, use) => {
    await use(new URL(sw.url()).host);
  },

  extPage: async ({ context, extensionId }, use) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/popup/popup.html?tabId=-1`);
    await use(page);
  },
});

export { expect };

export async function tabIdOf(sw, url) {
  return sw.evaluate(async (u) => {
    for (let i = 0; i < 50; i++) {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url === u);
      if (t) return t.id;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`tab not found: ${u}`);
  }, url);
}

export async function listBookmarks(extPage) {
  return extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const list = await db.listBookmarks();
    db.close();
    return list;
  });
}

export async function thumbInfo(extPage, bookmarkId) {
  return extPage.evaluate(async (id) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const thumb = await db.getThumb(id);
    db.close();
    if (!thumb) return null;
    const bmp = await createImageBitmap(thumb.blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const [r, g, b] = ctx.getImageData(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2), 1, 1).data;
    return { kind: thumb.kind, type: thumb.blob.type, width: bmp.width, height: bmp.height, center: [r, g, b] };
  }, bookmarkId);
}

export function closeTo(actual, expected, tolerance = 24) {
  return actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
}

// 一覧ページ用のダミーデータを拡張の DB へ直接入れる。サムネイルは色付きの WebP を生成する。
export async function seedBookmarks(extPage, { folders = [], bookmarks = [] }) {
  return extPage.evaluate(async ({ folders, bookmarks }) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const folderIds = {};
    for (const f of folders) {
      const created = await db.createFolder({ name: f.name, parentId: f.parent ? folderIds[f.parent] : null });
      folderIds[f.name] = created.id;
    }
    const ids = {};
    for (const b of bookmarks) {
      let thumb = null;
      if (b.color) {
        const c = new OffscreenCanvas(480, 270);
        const ctx = c.getContext('2d');
        ctx.fillStyle = b.color;
        ctx.fillRect(0, 0, 480, 270);
        thumb = { blob: await c.convertToBlob({ type: 'image/webp' }), kind: 'og-image', width: 480, height: 270 };
      }
      const rec = await db.addBookmark(
        { url: b.url, title: b.title, folderId: b.folder ? folderIds[b.folder] : null, favorite: b.favorite, createdAt: b.createdAt },
        { text: b.text ?? '', thumb },
      );
      ids[b.title] = rec.id;
      if (b.linkCheck) await db.putLinkCheck(rec.id, b.linkCheck);
    }
    db.close();
    return { folderIds, ids };
  }, { folders, bookmarks });
}

export async function openList(context, extensionId, hash = '') {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`chrome-extension://${extensionId}/pages/list.html${hash}`);
  await page.waitForSelector('body[data-ready="true"]');
  return page;
}
