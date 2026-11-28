import { normalizeUrl, historySearchText } from './url.js';

// 履歴の訪問は、webNavigation が知らせるナビゲーションの確定より前に記録される（実測では応答の遅いページでも数ミリ秒前だが、
// 両者の時刻は別々に付くので、ブラウザが忙しいときに備えて幅を広めに取る）。確定時刻ちょうどで切ると今回の訪問を「前回」と数え、
// 確定時刻にいちばん近い訪問を選ぶと直後に別タブで開いた訪問を今回と取り違えるので、確定以前のこの幅でいちばん新しい訪問を今回とする。
const SAME_NAVIGATION_MS = 1000;

function currentVisitCutoff(visitTimes, loadStartedAt) {
  const own = visitTimes.filter((t) => t <= loadStartedAt && t >= loadStartedAt - SAME_NAVIGATION_MS);
  return own.length > 0 ? Math.max(...own) : loadStartedAt;
}

export function aggregateVisits(visits, loadStartedAt) {
  const byId = new Map();
  for (const v of visits) {
    // 再読み込みは同じ閲覧の続きで、数えると何度も見たように見えてしまう。
    if (v?.transition === 'reload') continue;
    if (v && typeof v.visitTime === 'number') byId.set(v.visitId ?? `${v.visitTime}`, v.visitTime);
  }
  let times = [...byId.values()].sort((a, b) => a - b);
  if (typeof loadStartedAt !== 'number') {
    // 読み込み時刻が分からないタブ（拡張の導入前から開いていたもの）で全件数えると、今見ている分まで「前回」になる。
    times = times.slice(0, -1);
  } else {
    const cutoff = currentVisitCutoff(times, loadStartedAt);
    times = times.filter((t) => t < cutoff);
  }
  return {
    count: times.length,
    firstVisitTime: times.length > 0 ? times[0] : null,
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
