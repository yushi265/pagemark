export const ALL = '__all';
export const ROOT = '__root';

// 一覧ページとサイドパネルで絞り込みの意味がずれないよう、同じ関数を通す。タグは選んだものすべてが付いている項目に絞る。
export function matchesFilter(bookmark, { folder = ALL, favOnly = false, tagIds = [] } = {}) {
  if (folder === ROOT && bookmark.folderId !== null) return false;
  if (folder !== ALL && folder !== ROOT && bookmark.folderId !== folder) return false;
  if (favOnly && !bookmark.favorite) return false;
  return tagIds.every((id) => bookmark.tagIds.includes(id));
}

// 検索結果は関連度の順、そうでなければ新しい順に並べる。検索中はフォルダを問わない（全フォルダから探す）。
// onlyIds を渡すと、その中の項目だけに絞る（動画を保存したページだけ、など）。
export function filterBookmarks(bookmarks, { searchIds = null, folder = ALL, favOnly = false, tagIds = [], onlyIds = null }) {
  const allowed = (b) => !onlyIds || onlyIds.has(b.id);
  if (searchIds) {
    return searchIds
      .map((id) => bookmarks.get(id))
      .filter((b) => b && allowed(b) && matchesFilter(b, { favOnly, tagIds }));
  }
  return [...bookmarks.values()]
    .filter((b) => allowed(b) && matchesFilter(b, { folder, favOnly, tagIds }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function tagCounts(bookmarks) {
  const counts = new Map();
  for (const b of bookmarks.values()) for (const id of b.tagIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}
