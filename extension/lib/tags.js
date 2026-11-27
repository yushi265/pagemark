import { normalizeForSearch } from './search-index.js';

export const MAX_TAG_LENGTH = 40;

const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });

export function compareTags(a, b) {
  return collator.compare(a.name, b.name);
}

// 全角半角・大文字小文字だけ違う名前を別のタグにすると、絞り込みや検索で片方を取りこぼす。
export function tagKey(name) {
  return normalizeForSearch(name);
}

// 入力欄はカンマ（全角・読点を含む）で区切るので、名前の中には残せない。
export function cleanTagName(name) {
  const cleaned = String(name ?? '')
    .replace(/[,，、]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '') return null;
  return Array.from(cleaned).slice(0, MAX_TAG_LENGTH).join('');
}

export function splitTagInput(text) {
  return String(text ?? '')
    .split(/[,，、]/u)
    .map(cleanTagName)
    .filter(Boolean);
}

export function uniqueTagNames(names) {
  const seen = new Map();
  for (const raw of names) {
    const name = cleanTagName(raw);
    if (name && !seen.has(tagKey(name))) seen.set(tagKey(name), name);
  }
  return [...seen.values()];
}

// 画面に出したタグ（ID と名前）と今の入力から、外す ID と足す名前を求める。保存時に一式で置き換えると、
// 開いている間に別の画面で名前変更・統合されたタグを、古い名前で作り直してしまう。
export function tagChanges(shown, names) {
  const keys = new Set(names.map(tagKey));
  const shownKeys = new Set(shown.map((t) => tagKey(t.name)));
  const remove = shown.filter((t) => !keys.has(tagKey(t.name))).map((t) => t.id);
  const add = uniqueTagNames(names).filter((n) => !shownKeys.has(tagKey(n)));
  return remove.length === 0 && add.length === 0 ? null : { add, remove };
}

export function sameTagNames(a, b) {
  const ka = new Set(a.map(tagKey));
  const kb = new Set(b.map(tagKey));
  return ka.size === kb.size && [...ka].every((k) => kb.has(k));
}
