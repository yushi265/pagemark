import { normalizeUrl } from './url.js';

// content script（content/dim-links-loader.js・dim-links.js）はモジュールを読めずに同じ名前を直書きしているので、変えるときは合わせる。
export const DISMISSED_KEY = 'dismissed';

// IndexedDB に置かないのは、ほかのページの content script から直接読めず、リンクを薄くするたびに Service Worker を起こすことになるため。
function cleanEntry(raw) {
  const key = normalizeUrl(raw?.url);
  if (!key) return null;
  const at = Number.isFinite(raw.at) && Math.abs(raw.at) <= 8.64e15 ? raw.at : Date.now();
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : raw.url;
  return { key, entry: { url: raw.url, title, at } };
}

// 手で直したファイルや古い記録で、キーと URL が食い違ったり同じページが重なったりしても、URL から引き直して 1 件にまとめる。
export function parseDismissed(raw) {
  const list = {};
  const items = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
  for (const item of items) {
    const cleaned = cleanEntry(item);
    if (cleaned && !(list[cleaned.key]?.at >= cleaned.entry.at)) list[cleaned.key] = cleaned.entry;
  }
  return list;
}

export function dismissedEntry(list, url) {
  const key = normalizeUrl(url);
  return (key && list[key]) || null;
}

export function toggleDismissed(list, { url, title }, now = Date.now()) {
  const key = normalizeUrl(url);
  if (!key) return { list, entry: null };
  const next = { ...list };
  if (next[key]) {
    delete next[key];
    return { list: next, entry: null };
  }
  next[key] = { url, title: String(title ?? '').trim() || url, at: now };
  return { list: next, entry: next[key] };
}

// あとで見るのカードの×は付けるだけにする。切り替えにすると、別の画面で先に×を付けていたページから外してしまう。
export function addDismissed(list, { url, title }, now = Date.now()) {
  const key = normalizeUrl(url);
  if (!key || list[key]) return list;
  return { ...list, [key]: { url, title: String(title ?? '').trim() || url, at: now } };
}

export function removeDismissed(list, key) {
  if (!list[key]) return list;
  const next = { ...list };
  delete next[key];
  return next;
}

// 追加の読み込みでは、手元で先に付けた×の日付を残す（ファイルの方が古い判断とは限らないが、手元の表示を変えない）。
export function mergeDismissed(current, incoming, mode) {
  if (mode === 'replace') return { ...incoming };
  return { ...incoming, ...current };
}

export function dismissedEntries(list) {
  return Object.values(list).sort((a, b) => b.at - a.at);
}

export async function loadDismissed(storage = chrome.storage.local) {
  return parseDismissed((await storage.get(DISMISSED_KEY))[DISMISSED_KEY]);
}
