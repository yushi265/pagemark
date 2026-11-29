export const VISIT_LOG_PREFIX = 'visitLog:';
export const VISIT_LOG_RECENT = 5;

export const visitLogKey = (pageKey) => `${VISIT_LOG_PREFIX}${pageKey}`;

// 訪問を 1 件ずつ残すと、毎日開くページほど保存量が際限なく増える。through より前の訪問は回数と最初の時刻だけに畳み、
// through より後はブラウザの履歴から数えることで、同じ訪問を両方から数えない。直近の数件の時刻だけは残すのは、
// through より前に開いたタブの「前回」を、履歴が消された後でも求めるため。
export function parseVisitLog(value) {
  if (!value || typeof value !== 'object') return null;
  const { count, first, recent, through } = value;
  if (!Number.isInteger(count) || count < 0 || !Number.isFinite(through)) return null;
  if (count > 0 && !Number.isFinite(first)) return null;
  if (!Array.isArray(recent) || !recent.every(Number.isFinite)) return null;
  return { count, first: count > 0 ? first : null, recent: [...recent].sort((a, b) => a - b).slice(-VISIT_LOG_RECENT), through };
}

const EMPTY = Object.freeze({ count: 0, first: null, recent: Object.freeze([]), through: -Infinity });

const NO_VISITS = Object.freeze({ count: 0, firstVisitTime: null, lastVisitTime: null });

// times は履歴の訪問時刻（昇順・再読み込みを除く）。cutoff は今回の訪問の時刻で、これより前を「前回まで」とする。
// cutoff が null のときは、分かっている中でいちばん新しい訪問を今回とみなす。
export function priorVisits(record, times, cutoff) {
  const r = record ?? EMPTY;
  const at = cutoff ?? (times.length > 0 ? times[times.length - 1] : r.recent[r.recent.length - 1] ?? Infinity);
  if (r.through <= at) {
    const fresh = times.filter((t) => t >= r.through && t < at);
    const count = r.count + fresh.length;
    if (count === 0) return NO_VISITS;
    return {
      count,
      firstVisitTime: r.count > 0 ? r.first : fresh[0],
      lastVisitTime: fresh.length > 0 ? fresh[fresh.length - 1] : r.recent[r.recent.length - 1] ?? r.first,
    };
  }
  // 別のタブが後から開いた分まで取り込み済みなので、今回以降に取り込んだ分を差し引く。それらは最近の訪問なので普通は履歴に
  // 残っているが、履歴が消されると直近の時刻の分しか分からない。開いたままのタブは最初に求めた値を使い回すので（background.js）、
  // ここに来るのはタブを開いてから最初に求めるまでの間に別のタブが取り込んだときだけになる。
  const known = [...new Set([...r.recent, ...times])].sort((a, b) => a - b);
  const later = known.filter((t) => t >= at && t < r.through).length;
  const count = r.count - later;
  if (count <= 0) return NO_VISITS;
  const before = known.filter((t) => t < at);
  return { count, firstVisitTime: r.first, lastVisitTime: before.length > 0 ? before[before.length - 1] : r.first };
}

// upTo より前の訪問を記録に取り込む。変わらないときは同じ record を返す（書き込みを省くため）。
export function absorbVisits(record, times, upTo) {
  if (typeof upTo !== 'number') return record;
  const r = record ?? EMPTY;
  if (upTo <= r.through) return record;
  const fresh = times.filter((t) => t >= r.through && t < upTo);
  if (!record && fresh.length === 0) return record;
  return {
    count: r.count + fresh.length,
    first: r.count > 0 ? r.first : (fresh[0] ?? null),
    recent: [...r.recent, ...fresh].slice(-VISIT_LOG_RECENT),
    through: upTo,
  };
}

// 読んでから書くまでの間に別のタブの取り込みや「消す」が挟まると、片方の結果が消えるので、1 つずつ順に流す。
export function createVisitLog(storage = chrome.storage.local) {
  let chain = Promise.resolve();
  const run = (fn) => {
    const done = chain.then(fn);
    chain = done.catch(() => {});
    return done;
  };
  return {
    settle(pageKey, times, { cutoff, absorbUpTo }) {
      return run(async () => {
        const key = visitLogKey(pageKey);
        const record = parseVisitLog((await storage.get(key))[key]);
        const prior = priorVisits(record, times, cutoff);
        const next = absorbVisits(record, times, absorbUpTo);
        if (next !== record) await storage.set({ [key]: next });
        return prior;
      });
    },
    clear() {
      return run(async () => {
        // getKeys は Chrome 130 から。それより前のブラウザでは中身ごと読むしかない。
        const keys = storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null));
        const ours = keys.filter((k) => k.startsWith(VISIT_LOG_PREFIX));
        if (ours.length > 0) await storage.remove(ours);
        return ours.length;
      });
    },
  };
}
