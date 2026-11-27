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

export function sameTagNames(a, b) {
  const ka = new Set(a.map(tagKey));
  const kb = new Set(b.map(tagKey));
  return ka.size === kb.size && [...ka].every((k) => kb.has(k));
}
