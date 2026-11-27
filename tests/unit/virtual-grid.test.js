import { describe, it, expect } from 'vitest';
import { gridLayout, visibleRange } from '../../extension/lib/virtual-grid.js';

describe('gridLayout', () => {
  it('最小幅を満たす最大の列数でカードを並べる', () => {
    expect(gridLayout({ width: 1000, minCardWidth: 240, gap: 16 }).columns).toBe(3);
    expect(gridLayout({ width: 1024, minCardWidth: 240, gap: 16 }).columns).toBe(4);
    expect(gridLayout({ width: 100, minCardWidth: 240, gap: 16 }).columns).toBe(1);
  });
});

describe('visibleRange', () => {
  it('見えている行の前後だけを描画範囲にする', () => {
    const r = visibleRange({ scrollTop: 1000, viewportHeight: 600, rowHeight: 250, columns: 4, count: 3000, overscanRows: 2 });
    expect(r.firstVisible).toBe(16);
    expect(r.lastVisible).toBe(28);
    expect(r.start).toBe(8);
    expect(r.end).toBe(36);
  });

  it('末尾では件数を超えない', () => {
    const r = visibleRange({ scrollTop: 100000, viewportHeight: 600, rowHeight: 250, columns: 4, count: 10 });
    expect(r.end).toBe(10);
    expect(r.lastVisible).toBe(10);
    expect(r.firstVisible).toBe(8);
    expect(r.start).toBe(0);
  });
});
