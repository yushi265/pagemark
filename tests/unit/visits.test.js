import { describe, it, expect } from 'vitest';
import { aggregateVisits, getPriorVisits } from '../../extension/lib/visits.js';

const v = (visitId, visitTime) => ({ visitId: String(visitId), visitTime });

describe('aggregateVisits', () => {
  const load = 10_000_000;

  it('読み込み以降の訪問は数えず、前回の日時と回数を出す', () => {
    const result = aggregateVisits([v(1, 1000), v(2, 5000), v(3, load + 5), v(4, load + 50)], load);
    expect(result).toEqual({ count: 2, firstVisitTime: 1000, lastVisitTime: 5000 });
  });

  it('ナビゲーションの確定より数ミリ秒前に記録された今回の訪問も除く', () => {
    const result = aggregateVisits([v(1, 1000), v(2, load - 3)], load);
    expect(result).toEqual({ count: 1, firstVisitTime: 1000, lastVisitTime: 1000 });
  });

  it('ブラウザが忙しく確定の通知が訪問の記録より遅れても、今回の訪問を前回と数えない', () => {
    const result = aggregateVisits([v(1, 1000), v(2, load - 60)], load);
    expect(result).toEqual({ count: 1, firstVisitTime: 1000, lastVisitTime: 1000 });
  });

  it('直前に同じページを見ていても、確定にいちばん近い訪問だけを今回の分とする', () => {
    const result = aggregateVisits([v(1, load - 700), v(2, load - 10)], load);
    expect(result).toEqual({ count: 1, firstVisitTime: load - 700, lastVisitTime: load - 700 });
  });

  it('確定の直後に別タブで同じページを開いた訪問の方が近くても、今回の訪問と取り違えない', () => {
    const result = aggregateVisits([v(1, 1000), v(2, load - 7), v(3, load + 1)], load);
    expect(result).toEqual({ count: 1, firstVisitTime: 1000, lastVisitTime: 1000 });
  });

  it('今回の訪問がまだ記録されていなくても、1 秒以上前の前回を今回とみなして落とさない', () => {
    expect(aggregateVisits([v(1, load - 1400)], load)).toEqual({ count: 1, firstVisitTime: load - 1400, lastVisitTime: load - 1400 });
  });

  it('ずっと後に別タブで開いた訪問を、今回の分と取り違えない', () => {
    const result = aggregateVisits([v(1, load - 500), v(2, load - 2), v(3, load + 120_000)], load);
    expect(result).toEqual({ count: 1, firstVisitTime: load - 500, lastVisitTime: load - 500 });
  });

  it('再読み込みの訪問は数えない', () => {
    const result = aggregateVisits([v(1, 1000), { visitId: '2', visitTime: 2000, transition: 'reload' }], load);
    expect(result).toEqual({ count: 1, firstVisitTime: 1000, lastVisitTime: 1000 });
  });

  it('初めてのページは 0 回', () => {
    expect(aggregateVisits([v(1, load - 1)], load)).toEqual({ count: 0, firstVisitTime: null, lastVisitTime: null });
    expect(aggregateVisits([], load)).toEqual({ count: 0, firstVisitTime: null, lastVisitTime: null });
  });

  it('読み込み時刻が不明なときは最新の 1 回を今の分とみなす', () => {
    expect(aggregateVisits([v(1, 100), v(2, 300), v(3, 200)], null)).toEqual({ count: 2, firstVisitTime: 100, lastVisitTime: 200 });
  });

  it('同じ訪問 ID は重複して数えない', () => {
    expect(aggregateVisits([v(1, 100), v(1, 100), v(2, 200)], 10_000_000)).toEqual({
      count: 2,
      firstVisitTime: 100,
      lastVisitTime: 200,
    });
  });
});

describe('getPriorVisits', () => {
  it('クエリ違い・末尾スラッシュ違いの URL を同じページとして集計し、別ページは除く', async () => {
    const load = 10_000_000;
    const visitsByUrl = {
      'https://example.com/a?x=1': [v(1, 1000)],
      'https://example.com/a/': [v(2, 2000)],
      'https://example.com/a': [v(3, 3000), v(4, load)],
      'https://example.com/ab': [v(5, 4000)],
    };
    const history = {
      search: async ({ text }) => {
        expect(text).toBe('example.com/a');
        return Object.keys(visitsByUrl).map((url) => ({ url }));
      },
      getVisits: async ({ url }) => visitsByUrl[url] ?? [],
    };
    expect(await getPriorVisits(history, 'https://example.com/a#frag', load)).toEqual({ count: 3, firstVisitTime: 1000, lastVisitTime: 3000 });
  });
});
