import { normalizeUrl } from './url.js';
import { DuplicateBookmarkError, ValidationError } from './db.js';
import { extractPageInfo } from './extract-page.js';
import { planThumbnail } from './thumbnail-plan.js';
import { acquireThumbnail, faviconUrlFor } from './thumbnail.js';
import { truncateUtf8, MAX_TEXT_BYTES } from './search-index.js';

async function extract(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractPageInfo,
      args: [MAX_TEXT_BYTES],
    });
    return res?.result ?? null;
  } catch {
    // chrome:// や Web ストア、PDF ビューアなどスクリプトを差し込めないページでも、タイトルとアイコンだけで登録する。
    return null;
  }
}

async function captureScreenshot(tab) {
  if (!tab.active) return null;
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return await (await fetch(dataUrl)).blob();
  } catch {
    return null;
  }
}

export async function registerTab(db, tab, options = {}) {
  if (!normalizeUrl(tab.url)) throw new ValidationError('http(s) のページだけ登録できます');
  const existing = await db.findBookmarkByUrl(tab.url);
  if (existing) return { status: 'exists', bookmark: existing };

  const info = await extract(tab.id);
  // 動画フレームの切り抜きと同じ瞬間の画面が要るので、候補の取得に時間を使う前に撮っておく。
  const screenshot = await captureScreenshot(tab);
  const plan = planThumbnail(info ?? {});
  const thumb = await acquireThumbnail(plan, {
    screenshot,
    viewport: info?.viewport,
    faviconUrl: faviconUrlFor(tab.url),
  });

  const text = truncateUtf8(info?.text ?? '', MAX_TEXT_BYTES);
  try {
    const bookmark = await db.addBookmark(
      {
        url: tab.url,
        title: options.title ?? info?.title ?? tab.title,
        siteName: info?.siteName,
        folderId: options.folderId ?? null,
        favorite: options.favorite ?? false,
      },
      {
        text,
        thumb: thumb.blob
          ? { blob: thumb.blob, kind: thumb.kind, width: thumb.width, height: thumb.height }
          : null,
      },
    );
    return { status: 'created', bookmark, thumbAttempts: thumb.attempts };
  } catch (e) {
    if (e instanceof DuplicateBookmarkError) return { status: 'exists', bookmark: e.existing };
    throw e;
  }
}
