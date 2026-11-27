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
    // 差し込めないページ（PDF ビューアなど）で登録自体を失敗させると保存手段がなくなるため、タイトルとアイコンだけで続ける。
    return null;
  }
}

async function isShowing(tab) {
  try {
    const now = await chrome.tabs.get(tab.id);
    return now.active && now.windowId === tab.windowId && normalizeUrl(now.url) === normalizeUrl(tab.url);
  } catch {
    return false;
  }
}

// captureVisibleTab はタブではなくウィンドウを撮るので、撮影の前後で対象タブが表示中でなければ別タブの画面を保存しかねない。
async function captureScreenshot(tab) {
  if (!(await isShowing(tab))) return null;
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    if (!(await isShowing(tab))) return null;
    return await (await fetch(dataUrl)).blob();
  } catch {
    return null;
  }
}

export class PageChangedError extends Error {
  constructor() {
    super('登録中にページが切り替わりました。もう一度登録してください');
    this.name = 'PageChangedError';
  }
}

export async function registerTab(db, tab, options = {}) {
  if (!normalizeUrl(tab.url)) throw new ValidationError('http(s) のページだけ登録できます');
  const existing = await db.findBookmarkByUrl(tab.url);
  if (existing) return { status: 'exists', bookmark: existing };

  const info = await extract(tab.id);
  if (info && normalizeUrl(info.url) !== normalizeUrl(tab.url)) throw new PageChangedError();
  // 動画フレームの切り抜きと同じ瞬間の画面が要るので、候補の取得に時間を使う前に撮っておく。
  const screenshot = await captureScreenshot(tab);
  const plan = planThumbnail(info ?? {});
  const thumb = await acquireThumbnail(plan, {
    screenshot,
    viewport: info?.viewport,
    faviconUrl: faviconUrlFor(tab.url),
    pageUrl: tab.url,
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
        tags: options.tags ?? [],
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
