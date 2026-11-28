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

// 登録とあとで見るで同じ順（動画のサムネ → og:image → 画面 → アイコン）に取る。screenshot は、
// タブが表示中でなく画面を撮れなかったかどうかを呼び出し元が見分けるために返す。
export async function capturePage(tab) {
  const info = await extract(tab.id);
  if (info && normalizeUrl(info.url) !== normalizeUrl(tab.url)) throw new PageChangedError();
  // 動画フレームの切り抜きと同じ瞬間の画面が要るので、候補の取得に時間を使う前に撮っておく。
  const screenshot = await captureScreenshot(tab);
  const thumb = await acquireThumbnail(planThumbnail(info ?? {}), {
    screenshot,
    viewport: info?.viewport,
    faviconUrl: faviconUrlFor(tab.url),
    pageUrl: tab.url,
  });
  return {
    info,
    screenshot: Boolean(screenshot),
    thumb: thumb.blob ? { blob: thumb.blob, kind: thumb.kind, width: thumb.width, height: thumb.height } : null,
    attempts: thumb.attempts,
  };
}

export async function registerTab(db, tab, options = {}) {
  if (!normalizeUrl(tab.url)) throw new ValidationError('http(s) のページだけ登録できます');
  const existing = await db.findBookmarkByUrl(tab.url);
  if (existing) return { status: 'exists', bookmark: existing };

  const { info, thumb, attempts } = await capturePage(tab);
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
      { text, thumb },
    );
    return { status: 'created', bookmark, thumbAttempts: attempts };
  } catch (e) {
    if (e instanceof DuplicateBookmarkError) return { status: 'exists', bookmark: e.existing };
    throw e;
  }
}

export async function addTabToLater(db, tab) {
  if (!normalizeUrl(tab.url)) throw new ValidationError('http(s) のページだけ追加できます');
  const existing = await db.findLaterByUrl(tab.url);
  if (existing) return { status: 'exists', item: existing };
  const { info, thumb } = await capturePage(tab);
  return db.addLater({ url: tab.url, title: info?.title ?? tab.title, siteName: info?.siteName }, { thumb });
}

// リンクから足した項目は開いていないので、画像は後でそのページを開いたときに埋める。撮れる画面がないうちに
// アイコンで埋めてしまうと、本来の画像を二度と取りに行かないので、そのときは次に表示されるまで待つ。
export async function fillLaterFromTab(db, tab) {
  const item = await db.findLaterByUrl(tab.url);
  if (!item?.needsThumb) return null;
  const { info, thumb, screenshot } = await capturePage(tab);
  if (!screenshot && (!thumb || thumb.kind === 'favicon')) return null;
  return db.fillLater(item.id, item.url, { thumb, title: info?.title ?? tab.title, siteName: info?.siteName });
}
