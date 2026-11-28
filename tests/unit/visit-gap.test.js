import { describe, it, expect } from 'vitest';
import {
  describeVisitGap,
  visitGapTier,
  calendarDaysBetween,
  isValidVisitGapDays,
  VISIT_GAP_BADGE_COLORS,
} from '../../extension/lib/visit-gap.js';

const now = new Date(2026, 10, 28, 9, 30).getTime();
const daysAgo = (days, hour = 12) => new Date(2026, 10, 28 - days, hour).getTime();
const seen = (lastVisitTime, count = 2) => ({ count, lastVisitTime });

describe('describeVisitGap', () => {
  it.each([
    [1, '昨日見た'],
    [3, '3日前に見た'],
    [13, '13日前に見た'],
    [14, '2週間前に見た'],
    [29, '4週間前に見た'],
    [30, '1か月前に見た'],
    [46, '1か月半前に見た'],
    [61, '2か月前に見た'],
    [170, '5か月半前に見た'],
    [183, '半年ぶり'],
    [280, '9か月ぶり'],
    [365, '1年ぶり'],
    [550, '1年半ぶり'],
    [800, '2年ぶり'],
  ])('%i 日前の訪問は「%s」', (days, text) => {
    expect(describeVisitGap(seen(daysAgo(days)), now)).toBe(text);
  });

  it('今日の訪問は、今回が何回目かを添える', () => {
    expect(describeVisitGap(seen(daysAgo(0, 8), 2), now)).toBe('今日見た（3回目）');
  });

  it('昨夜遅くの訪問は、24 時間たっていなくても昨日と数える', () => {
    expect(describeVisitGap(seen(new Date(2026, 10, 27, 23, 50).getTime()), now)).toBe('昨日見た');
  });

  it('前回が無ければ「初めて」', () => {
    expect(describeVisitGap({ count: 0, lastVisitTime: null }, now)).toBe('初めて');
  });

  it('時計のずれで前回が未来でも、今日として扱う', () => {
    expect(describeVisitGap(seen(now + 60_000, 1), now)).toBe('今日見た（2回目）');
  });
});

describe('visitGapTier', () => {
  it.each([
    [0, 'today'],
    [1, 'week'],
    [7, 'week'],
    [8, 'month'],
    [30, 'month'],
    [31, 'quarter'],
    [90, 'quarter'],
    [91, 'older'],
  ])('既定の区切りで %i 日前は %s', (days, tier) => {
    expect(visitGapTier(seen(daysAgo(days)), now)).toBe(tier);
  });

  it('初めてのページは first', () => {
    expect(visitGapTier({ count: 0, lastVisitTime: null }, now)).toBe('first');
  });

  it('設定した区切りの日数で帯を分ける', () => {
    expect(visitGapTier(seen(daysAgo(3)), now, [2, 4, 6])).toBe('month');
    expect(visitGapTier(seen(daysAgo(7)), now, [2, 4, 6])).toBe('older');
  });

  it('不正な区切りが渡っても既定の区切りで分ける', () => {
    expect(visitGapTier(seen(daysAgo(20)), now, [30, 7, 90])).toBe('month');
  });
});

describe('calendarDaysBetween', () => {
  it('夏時間の切り替えをまたいでも暦の日数を返す', () => {
    expect(calendarDaysBetween(new Date(2026, 2, 1, 0, 0).getTime(), new Date(2026, 3, 1, 0, 0).getTime())).toBe(31);
  });
});

describe('isValidVisitGapDays', () => {
  it.each([
    [[7, 30, 90], true],
    [[1, 2, 3650], true],
    [[0, 30, 90], false],
    [[-7, 30, 90], false],
    [[7, 7, 90], false],
    [[30, 7, 90], false],
    [[7, 30, 3651], false],
    [[7.5, 30, 90], false],
    [[7, 30], false],
    ['7,30,90', false],
  ])('%j は %s', (days, valid) => {
    expect(isValidVisitGapDays(days)).toBe(valid);
  });
});

// WCAG 2.x の相対輝度とコントラスト比。
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('VISIT_GAP_BADGE_COLORS', () => {
  it.each(Object.entries(VISIT_GAP_BADGE_COLORS))('%s のバッジの文字は地の色に対して読める濃さ', (_, { background, text }) => {
    expect(contrast(background, text)).toBeGreaterThanOrEqual(4.5);
  });
});
