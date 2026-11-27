import { parseQuery, gramsForTerm, searchableText, normalizeForSearch } from './search-index.js';

const SEARCH_BATCH = 64;

function intersect(a, b) {
  const out = new Set();
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) out.add(x);
  return out;
}

// タグ名を本文と同じ bigram 索引に入れると、タグの名前変更・削除・統合のたびに付いている全項目の索引を作り直すことになる。
// 語ごとに「本文の索引の候補」と「その語を名前に含むタグが付いた項目」の和をとり、語どうしは積をとる。
async function candidateIds(idb, terms, tagNames) {
  const tx = idb.transaction(['grams', 'bookmarks']);
  const gramIndex = tx.objectStore('grams').index('gram');
  const tagIndex = tx.objectStore('bookmarks').index('tagIds');
  let result = null;
  for (const term of terms) {
    let forTerm = null;
    for (const gram of gramsForTerm(term)) {
      const ids = new Set(await gramIndex.getAllKeys(gram));
      forTerm = forTerm === null ? ids : intersect(forTerm, ids);
      if (forTerm.size === 0) break;
    }
    forTerm ??= new Set();
    for (const [tagId, name] of tagNames) {
      if (name.includes(term)) for (const id of await tagIndex.getAllKeys(tagId)) forTerm.add(id);
    }
    result = result === null ? forTerm : intersect(result, forTerm);
    if (result.size === 0) break;
  }
  await tx.done;
  return result ?? new Set();
}

function tagsText(record, tagNames) {
  return record.tagIds.map((id) => tagNames.get(id) ?? '').join(' ');
}

function score(terms, record, tagNames) {
  const title = normalizeForSearch(record.title);
  const url = normalizeForSearch(record.url);
  const tags = tagsText(record, tagNames);
  let s = 0;
  for (const term of terms) {
    if (title.includes(term)) s += 3;
    else if (tags.includes(term) || url.includes(term)) s += 2;
    else s += 1;
  }
  return s;
}

// bigram の積集合だけでは「東京」「京都」を含む文書が「東京都」に当たるような誤検出が残るため、本文で必ず確かめる。
export async function searchBookmarks(db, query, { isCancelled = () => false } = {}) {
  const terms = parseQuery(query);
  if (terms.length === 0) return null;
  const tagNames = new Map((await db.listTags()).map((t) => [t.id, t.key]));
  const candidates = await candidateIds(db.idb, terms, tagNames);
  if (candidates.size === 0 || isCancelled()) return [];
  // 2 文字以下の語は索引の unigram / bigram そのものなので、本文を読み直さなくても一致が確定する。
  const exact = terms.every((t) => Array.from(t).length <= 2);
  const tx = db.idb.transaction(['bookmarks', 'texts']);
  const bookmarks = tx.objectStore('bookmarks');
  const texts = tx.objectStore('texts');
  const hits = [];
  const check = async (id) => {
    if (exact) {
      const record = await bookmarks.get(id);
      if (record) hits.push({ id, score: score(terms, record, tagNames), createdAt: record.createdAt });
      return;
    }
    const [record, text] = await Promise.all([bookmarks.get(id), texts.get(id)]);
    if (!record || isCancelled()) return;
    const hay = `${searchableText({ ...record, text: text?.text ?? '' })}\n${tagsText(record, tagNames)}`;
    if (terms.every((t) => hay.includes(t))) hits.push({ id, score: score(terms, record, tagNames), createdAt: record.createdAt });
  };
  // 候補全件の本文読み取りを一度に発行すると、取り消された古い検索でも I/O とコピーが止まらないため小分けにする。
  const ids = [...candidates];
  for (let i = 0; i < ids.length && !isCancelled(); i += SEARCH_BATCH) {
    await Promise.all(ids.slice(i, i + SEARCH_BATCH).map(check));
  }
  await tx.done;
  if (isCancelled()) return [];
  hits.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
  return hits.map((h) => h.id);
}
