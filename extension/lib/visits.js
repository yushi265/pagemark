import { normalizeUrl, historySearchText } from './url.js';

// 拡張の Service Worker が眠っていると、タブの読み込みを知らせる tabs.onUpdated は訪問の記録より遅れて届く。
// 読み込み時刻ちょうどで切ると今回の訪問を「前回」と数えてしまうので、直前のこの幅にある訪問は今回の分とみなす。
export const LOAD_MATCH_WINDOW_MS = 1000;

// 今回の訪問は読み込みの通知とほぼ同時（小数ミリ秒の差で後のことも多い）に記録されるので、まず通知の直前以後で
// いちばん近い訪問を今回の分とみなす。広い幅で通知より前の訪問を先に選ぶと、まだ記録されていない今回の代わりに
// 直前の前回を落としてしまうため、前へさかのぼるのは Service Worker の起動遅れぶんの狭い幅に限る。
const SAME_MOMENT_MS = 50;
// 読み込みの遅いサーバーでは訪問の記録が通知より数秒後になる。それより後は別タブなどで開いた後の訪問で、
// 今回の候補に入れると直前の本当の今回分を押しのけてしまう。
const LATE_COMMIT_MS = 30_000;

export function currentVisitCutoff(visitTimes, loadStartedAt) {
  if (typeof loadStartedAt !== 'number') return null;
  const nearest = (list) => list.reduce((best, t) => (best === null || Math.abs(t - loadStartedAt) < Math.abs(best - loadStartedAt) ? t : best), null);
  const current = nearest(visitTimes.filter((t) => t >= loadStartedAt - SAME_MOMENT_MS && t <= loadStartedAt + LATE_COMMIT_MS));
  if (current !== null) return Math.min(loadStartedAt, current);
  const late = nearest(visitTimes.filter((t) => t >= loadStartedAt - LOAD_MATCH_WINDOW_MS && t < loadStartedAt));
  return late === null ? loadStartedAt : late;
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
