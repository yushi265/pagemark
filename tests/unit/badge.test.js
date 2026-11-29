import { describe, it, expect } from 'vitest';
import { badgeFor } from '../../extension/lib/badge.js';

const now = new Date(2026, 10, 28, 9, 30).getTime();
const daysAgo = (days) => new Date(2026, 10, 28 - days, 12).getTime();
const page = (visits, media = []) => ({ supported: true, visits, bookmark: null, media });

describe('badgeFor', () => {
  it('数字は今回を含めた訪問回数で、地の色で前回からの間隔を表す', () => {
    const badge = badgeFor(page({ count: 4, firstVisitTime: daysAgo(80), lastVisitTime: daysAgo(3) }), { now });
    expect(badge.text).toBe('5');
    expect(badge.title).toContain('今回で 5 回目です');
    expect(badge.colors).toEqual({ background: '#2563eb', text: '#ffffff' });
  });

  it('黄の帯では、地に対して読める濃い文字色にする', () => {
    const badge = badgeFor(page({ count: 1, firstVisitTime: daysAgo(45), lastVisitTime: daysAgo(45) }), { now });
    expect(badge.colors).toEqual({ background: '#facc15', text: '#1f2328' });
  });

  it('設定した区切りで色を決める', () => {
    const visits = { count: 1, firstVisitTime: daysAgo(5), lastVisitTime: daysAgo(5) };
    expect(badgeFor(page(visits), { now, visitGapDays: [2, 4, 6] }).colors.background).toBe('#facc15');
    expect(badgeFor(page(visits), { now, visitGapDays: [1, 2, 3] }).colors.background).toBe('#4b5563');
  });

  it('保存できる動画があっても、地の色は前回からの間隔で決める', () => {
    const badge = badgeFor(page({ count: 2, firstVisitTime: daysAgo(1), lastVisitTime: daysAgo(0) }, [{ status: 'ok' }]), { now });
    expect(badge.text).toBe('▶3');
    expect(badge.colors).toEqual({ background: '#1e3a8a', text: '#ffffff' });
    const older = badgeFor(page({ count: 1, firstVisitTime: daysAgo(45), lastVisitTime: daysAgo(45) }, [{ status: 'ok' }]), { now });
    expect(older.colors).toEqual({ background: '#facc15', text: '#1f2328' });
  });

  it('初めてのページで保存できる動画があるときは、間隔の色が無いので紫にする', () => {
    const badge = badgeFor(page({ count: 0, firstVisitTime: null, lastVisitTime: null }, [{ status: 'ok' }]), { now });
    expect(badge.text).toBe('▶');
    expect(badge.colors).toEqual({ background: '#6d28d9', text: '#ffffff' });
  });

  it('数字は「今日見た（○回目）」と同じ数で、桁があふれる手前で丸める', () => {
    const today = (count) => page({ count, firstVisitTime: daysAgo(3), lastVisitTime: daysAgo(0) });
    expect(badgeFor(today(998), { now }).text).toBe('999');
    expect(badgeFor(today(999), { now }).text).toBe('999+');
    expect(badgeFor({ ...today(98), media: [{ status: 'ok' }] }, { now }).text).toBe('▶99');
    expect(badgeFor({ ...today(99), media: [{ status: 'ok' }] }, { now }).text).toBe('▶99+');
  });

  it('初めてのページは数字を出さない', () => {
    expect(badgeFor(page({ count: 0, firstVisitTime: null, lastVisitTime: null }), { now }).text).toBe('');
  });
});
