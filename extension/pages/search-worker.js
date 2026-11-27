import { PagemarkDb } from '../lib/db.js';
import { searchBookmarks } from '../lib/search.js';

const dbPromise = PagemarkDb.open();

let latest = 0;

// 入力中に古い検索を最後まで走らせると、大きな本文の読み直しが積み重なって新しい検索を待たせる。
self.onmessage = async (event) => {
  const { requestId, query } = event.data;
  latest = requestId;
  try {
    const started = performance.now();
    const ids = await searchBookmarks(await dbPromise, query, { isCancelled: () => latest !== requestId });
    if (latest !== requestId) {
      self.postMessage({ requestId, cancelled: true });
      return;
    }
    self.postMessage({ requestId, ids, elapsedMs: performance.now() - started });
  } catch (e) {
    self.postMessage({ requestId, error: String(e?.message ?? e) });
  }
};
