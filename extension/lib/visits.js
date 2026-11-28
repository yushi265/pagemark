import { normalizeUrl, historySearchText } from './url.js';
import { priorVisits } from './visit-log.js';

// 履歴の訪問は、webNavigation が知らせるナビゲーションの確定より前に記録される（実測では応答の遅いページでも数ミリ秒前だが、
// 両者の時刻は別々に付くので、ブラウザが忙しいときに備えて幅を広めに取る）。確定時刻ちょうどで切ると今回の訪問を「前回」と数え、
// 確定時刻にいちばん近い訪問を選ぶと直後に別タブで開いた訪問を今回と取り違えるので、確定以前のこの幅でいちばん新しい訪問を今回とする。
const SAME_NAVIGATION_MS = 1000;

export function visitTimes(visits) {
  const byId = new Map();
  for (const v of visits) {
    // 再読み込みは同じ閲覧の続きで、数えると何度も見たように見えてしまう。
    if (v?.transition === 'reload') continue;
    if (v && typeof v.visitTime === 'number') byId.set(v.visitId ?? `${v.visitTime}`, v.visitTime);
  }
  return [...byId.values()].sort((a, b) => a - b);
}

// cutoff より前が「前回まで」。absorbUpTo より前は拡張の記録に取り込んでよい（今回の訪問が履歴に見つかればそれも含める）。
export function currentVisit(times, loadStartedAt) {
  if (typeof loadStartedAt !== 'number') {
    // 読み込み時刻が分からないタブ（拡張の導入前から開いていたもの）で全件数えると、今見ている分まで「前回」になる。
    if (times.length === 0) return { cutoff: null, absorbUpTo: null };
    const latest = times[times.length - 1];
    return { cutoff: latest, absorbUpTo: latest + 1 };
  }
  const own = times.filter((t) => t <= loadStartedAt && t >= loadStartedAt - SAME_NAVIGATION_MS);
  if (own.length > 0) {
    const at = Math.max(...own);
    return { cutoff: at, absorbUpTo: at + 1 };
  }
  // 今回の訪問がまだ履歴に無いときは、後から確定時刻より少し前の時刻で記録されても取りこぼさないよう、その幅の手前までにとどめる。
  return { cutoff: loadStartedAt, absorbUpTo: loadStartedAt - SAME_NAVIGATION_MS };
}

export function aggregateVisits(visits, loadStartedAt) {
  const times = visitTimes(visits);
  return priorVisits(null, times, currentVisit(times, loadStartedAt).cutoff);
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

// ブラウザの履歴は 90 日ほどで消えるので、拡張の記録（log）と合わせて数え、今回までの訪問を記録へ取り込む。
export async function getPriorVisits(history, url, loadStartedAt, log = null) {
  const times = visitTimes(await collectVisits(history, url));
  const current = currentVisit(times, loadStartedAt);
  if (!log) return priorVisits(null, times, current.cutoff);
  return log.settle(normalizeUrl(url), times, current);
}
