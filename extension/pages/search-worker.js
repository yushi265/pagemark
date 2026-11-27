import { PagemarkDb } from '../lib/db.js';
import { searchBookmarks } from '../lib/search.js';

const dbPromise = PagemarkDb.open();

self.onmessage = async (event) => {
  const { requestId, query } = event.data;
  try {
    const started = performance.now();
    const ids = await searchBookmarks(await dbPromise, query);
    self.postMessage({ requestId, ids, elapsedMs: performance.now() - started });
  } catch (e) {
    self.postMessage({ requestId, error: String(e?.message ?? e) });
  }
};
