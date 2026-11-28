import { describe, it, expect } from 'vitest';
import { badgeFor } from '../../extension/lib/badge.js';

const now = new Date(2026, 10, 28, 9, 30).getTime();
const daysAgo = (days) => new Date(2026, 10, 28 - days, 12).getTime();
const page = (visits, media = []) => ({ supported: true, visits, bookmark: null, media });

describe('badgeFor', () => {
  it('数字は前回までの訪問回数のまま、地の色で前回からの間隔を表す', () => {
    const badge = badgeFor(page({ count: 4, firstVisitTime: daysAgo(80), lastVisitTime: daysAgo(3) }), { now });
    expect(badge.text).toBe('4');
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

  it('保存できる動画があるときは、間隔より動画の紫を優先する', () => {
    const badge = badgeFor(page({ count: 2, firstVisitTime: daysAgo(1), lastVisitTime: daysAgo(0) }, [{ status: 'ok' }]), { now });
    expect(badge.text).toBe('▶2');
    expect(badge.colors).toEqual({ background: '#6d28d9', text: '#ffffff' });
  });

  it('初めてのページは数字を出さない', () => {
    expect(badgeFor(page({ count: 0, firstVisitTime: null, lastVisitTime: null }), { now }).text).toBe('');
  });
});
