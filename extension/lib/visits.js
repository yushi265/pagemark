import { normalizeUrl, historySearchText } from './url.js';

// 拡張の Service Worker が眠っていると、タブの読み込みを知らせる tabs.onUpdated は訪問の記録より遅れて届く。
// 読み込み時刻ちょうどで切ると今回の訪問を「前回」と数えてしまうので、直前のこの幅にある訪問は今回の分とみなす。
export const LOAD_MATCH_WINDOW_MS = 3000;

export function currentVisitCutoff(visitTimes, loadStartedAt) {
  if (typeof loadStartedAt !== 'number') return null;
  // 訪問時刻は小数ミリ秒で、通知の時刻より僅かに後になることもあるため、前後を問わずいちばん近い訪問を今回の分とする。
  let best = null;
  for (const t of visitTimes) {
    if (t < loadStartedAt - LOAD_MATCH_WINDOW_MS) continue;
    if (best === null || Math.abs(t - loadStartedAt) < Math.abs(best - loadStartedAt)) best = t;
  }
  return best === null ? loadStartedAt : Math.min(best, loadStartedAt);
}

export function aggregateVisits(visits, loadStartedAt) {
  const byId = new Map();
  for (const v of visits) {
    // 再読み込みは同じ閲覧の続きで、数えると何度も見たように見えてしまう。
    if (v?.transition === 'reload') continue;
    if (v && typeof v.visitTime === 'number') byId.set(v.visitId ?? `${v.visitTime}`, v.visitTime);
  }
  let times = [...byId.values()].sort((a, b) => a - b);
  const cutoff = currentVisitCutoff(times, loadStartedAt);
  if (cutoff === null) {
    // 読み込み時刻が分からないタブ（拡張の導入前から開いていたもの）で全件数えると、今見ている分まで「前回」になる。
    times = times.slice(0, -1);
  } else {
    times = times.filter((t) => t < cutoff);
  }
  return {
    count: times.length,
    lastVisitTime: times.length > 0 ? times[times.length - 1] : null,
  };
}

export async function collectVisits(history, url) {
  const key = normalizeUrl(url);
  if (!key) return [];
  const items = await history.search({ text: historySearchText(url), startTime: 0, maxResults: 1000 });
  const urls = new Set([url]);
  for (const item of items) {
    if (item.url && normalizeUrl(item.url) === key) urls.add(item.url);
  }
  const lists = await Promise.all([...urls].map((u) => history.getVisits({ url: u })));
  return lists.flat();
}

export async function getPriorVisits(history, url, loadStartedAt) {
  return aggregateVisits(await collectVisits(history, url), loadStartedAt);
}
