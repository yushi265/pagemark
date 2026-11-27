export function normalizeForSearch(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
}

// 1 文字の検索語にも索引で答えられるよう、bigram に加えて unigram も持つ。
export function gramsOf(normalized) {
  const grams = new Set();
  for (const token of normalized.split(' ')) {
    const chars = Array.from(token);
    for (let i = 0; i < chars.length; i++) {
      grams.add(chars[i]);
      if (i + 1 < chars.length) grams.add(chars[i] + chars[i + 1]);
    }
  }
  grams.delete('');
  return grams;
}

export function searchableText({ title, url, text }) {
  return normalizeForSearch(`${title ?? ''}\n${url ?? ''}\n${text ?? ''}`);
}

export function documentGrams(doc) {
  return [...gramsOf(searchableText(doc))];
}

export function parseQuery(query) {
  const terms = normalizeForSearch(query).split(' ').filter(Boolean);
  return [...new Set(terms)];
}

export function gramsForTerm(term) {
  const chars = Array.from(term);
  if (chars.length === 1) return [term];
  const grams = new Set();
  for (let i = 0; i + 1 < chars.length; i++) grams.add(chars[i] + chars[i + 1]);
  return [...grams];
}

export function truncateUtf8(text, maxBytes) {
  const encoder = new TextEncoder();
  let end = text.length;
  if (encoder.encode(text).length > maxBytes) {
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (encoder.encode(text.slice(0, mid)).length <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    end = lo;
  }
  // 呼び出し元で UTF-16 単位に切られていることもあるので、上限内でも末尾の片割れサロゲートは必ず落とす。
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

export const MAX_TEXT_BYTES = 100 * 1024;
