import { parseQuery, gramsForTerm, searchableText, normalizeForSearch } from './search-index.js';

function intersect(a, b) {
  const out = new Set();
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) out.add(x);
  return out;
}

async function candidateIds(idb, terms) {
  const grams = [...new Set(terms.flatMap(gramsForTerm))];
  const tx = idb.transaction('grams');
  const index = tx.store.index('gram');
  let result = null;
  for (const gram of grams) {
    const ids = new Set(await index.getAllKeys(gram));
    result = result === null ? ids : intersect(result, ids);
    if (result.size === 0) break;
  }
  await tx.done;
  return result ?? new Set();
}

function score(terms, record) {
  const title = normalizeForSearch(record.title);
  const url = normalizeForSearch(record.url);
  let s = 0;
  for (const term of terms) {
    if (title.includes(term)) s += 3;
    else if (url.includes(term)) s += 2;
    else s += 1;
  }
  return s;
}

// bigram の積集合だけでは「東京」「京都」を含む文書が「東京都」に当たるような誤検出が残るため、本文で必ず確かめる。
export async function searchBookmarks(db, query) {
  const terms = parseQuery(query);
  if (terms.length === 0) return null;
  const candidates = await candidateIds(db.idb, terms);
  if (candidates.size === 0) return [];
  const tx = db.idb.transaction(['bookmarks', 'texts']);
  const bookmarks = tx.objectStore('bookmarks');
  const texts = tx.objectStore('texts');
  const hits = [];
  await Promise.all(
    [...candidates].map(async (id) => {
      const [record, text] = await Promise.all([bookmarks.get(id), texts.get(id)]);
      if (!record) return;
      const hay = searchableText({ ...record, text: text?.text ?? '' });
      if (terms.every((t) => hay.includes(t))) hits.push({ id, score: score(terms, record), createdAt: record.createdAt });
    }),
  );
  await tx.done;
  hits.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
  return hits.map((h) => h.id);
}
