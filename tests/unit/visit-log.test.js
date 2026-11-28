import { describe, it, expect } from 'vitest';
import {
  absorbVisits,
  priorVisits,
  parseVisitLog,
  createVisitLog,
  visitLogKey,
  VISIT_LOG_RECENT,
} from '../../extension/lib/visit-log.js';
import { getPriorVisits } from '../../extension/lib/visits.js';

const DAY = 24 * 60 * 60 * 1000;

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(key) {
      if (key === null) return { ...data };
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data[k] = structuredClone(v);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
    },
  };
}

// 90 日より前の訪問が消える、ブラウザの履歴の代わり。
function fakeHistory(url) {
  let visits = [];
  let id = 0;
  return {
    visit(time) {
      visits.push({ visitId: String(++id), visitTime: time });
    },
    expireBefore(time) {
      visits = visits.filter((v) => v.visitTime >= time);
    },
    clear() {
      visits = [];
    },
    search: async () => [{ url }],
    getVisits: async () => [...visits],
  };
}

describe('priorVisits と absorbVisits', () => {
  it('記録が無ければ、履歴の今回より前の訪問だけを数える', () => {
    expect(priorVisits(null, [100, 200, 300], 300)).toEqual({ count: 2, firstVisitTime: 100, lastVisitTime: 200 });
  });

  it('取り込んだ分は記録から、それより後は履歴から数え、同じ訪問を二重に数えない', () => {
    const record = absorbVisits(null, [100, 200, 300], 301);
    expect(record).toEqual({ count: 3, first: 100, recent: [100, 200, 300], through: 301 });
    expect(priorVisits(record, [100, 200, 300, 400, 500], 500)).toEqual({ count: 4, firstVisitTime: 100, lastVisitTime: 400 });
  });

  it('履歴から消えた訪問も、記録に取り込んであれば数える', () => {
    const record = absorbVisits(null, [100, 200], 201);
    expect(priorVisits(record, [900], 900)).toEqual({ count: 2, firstVisitTime: 100, lastVisitTime: 200 });
  });

  it('後から開いた別のタブが先に取り込んでも、今のタブはそれより後の訪問を数えない', () => {
    const record = absorbVisits(null, [100, 200, 300], 301);
    expect(priorVisits(record, [100, 200, 300], 200)).toEqual({ count: 1, firstVisitTime: 100, lastVisitTime: 100 });
    // 履歴が消された後でも、直近の時刻から前回を求める。
    expect(priorVisits(record, [], 200)).toEqual({ count: 1, firstVisitTime: 100, lastVisitTime: 100 });
  });

  it('今回の時刻が分からないときは、分かっている中でいちばん新しい訪問を今回とみなす', () => {
    const record = absorbVisits(null, [100, 200], 201);
    expect(priorVisits(record, [], null)).toEqual({ count: 1, firstVisitTime: 100, lastVisitTime: 100 });
    expect(priorVisits(null, [], null)).toEqual({ count: 0, firstVisitTime: null, lastVisitTime: null });
  });

  it('取り込み済みの範囲より前の訪問を取り込み直さない', () => {
    const record = absorbVisits(null, [100, 200], 201);
    expect(absorbVisits(record, [100, 200], 201)).toBe(record);
    expect(absorbVisits(record, [100, 200], 150)).toBe(record);
    expect(absorbVisits(record, [50, 100, 200, 250], 260)).toEqual({ count: 3, first: 100, recent: [100, 200, 250], through: 260 });
  });

  it('訪問が無ければ記録を作らない', () => {
    expect(absorbVisits(null, [], 500)).toBeNull();
    expect(absorbVisits(null, [100], null)).toBeNull();
  });

  it('何度訪ねても、残す時刻は直近の数件だけにする', () => {
    const times = Array.from({ length: 50 }, (_, i) => (i + 1) * 10);
    const record = absorbVisits(null, times, 1000);
    expect(record.count).toBe(50);
    expect(record.first).toBe(10);
    expect(record.recent).toEqual(times.slice(-VISIT_LOG_RECENT));
  });
});

describe('parseVisitLog', () => {
  it('壊れた記録は無いものとして扱う', () => {
    expect(parseVisitLog(undefined)).toBeNull();
    expect(parseVisitLog({ count: -1, first: 1, recent: [], through: 2 })).toBeNull();
    expect(parseVisitLog({ count: 1, first: null, recent: [], through: 2 })).toBeNull();
    expect(parseVisitLog({ count: 1, first: 1, recent: ['x'], through: 2 })).toBeNull();
    expect(parseVisitLog({ count: 1, first: 1, recent: [1] })).toBeNull();
  });

  it('正しい記録はそのまま読む', () => {
    expect(parseVisitLog({ count: 2, first: 1, recent: [5, 1], through: 6 })).toEqual({ count: 2, first: 1, recent: [1, 5], through: 6 });
  });
});

describe('拡張の記録とブラウザの履歴を合わせた訪問回数', () => {
  const url = 'https://example.com/a';

  it('前回の訪問が履歴から消えた 90 日より前でも、前回の日時と回数が分かる', async () => {
    const storage = memoryStorage();
    const log = createVisitLog(storage);
    const history = fakeHistory(url);
    const t0 = 1_000_000_000_000;

    history.visit(t0);
    expect(await getPriorVisits(history, url, t0 + 5, log)).toEqual({ count: 0, firstVisitTime: null, lastVisitTime: null });
    history.visit(t0 + 10 * DAY);
    expect(await getPriorVisits(history, url, t0 + 10 * DAY + 5, log)).toEqual({ count: 1, firstVisitTime: t0, lastVisitTime: t0 });

    history.expireBefore(t0 + 200 * DAY - 90 * DAY);
    history.visit(t0 + 200 * DAY);
    expect(await getPriorVisits(history, url, t0 + 200 * DAY + 5, log)).toEqual({
      count: 2,
      firstVisitTime: t0,
      lastVisitTime: t0 + 10 * DAY,
    });
  });

  it('同じタブで描き直しても、同じ訪問を重ねて数えない', async () => {
    const log = createVisitLog(memoryStorage());
    const history = fakeHistory(url);
    history.visit(100);
    history.visit(200);
    const first = await getPriorVisits(history, url, 205, log);
    const again = await getPriorVisits(history, url, 205, log);
    expect(again).toEqual(first);
    expect(again.count).toBe(1);
  });

  it('ブラウザの履歴を消しても、拡張の記録から数える', async () => {
    const log = createVisitLog(memoryStorage());
    const history = fakeHistory(url);
    history.visit(100);
    await getPriorVisits(history, url, 105, log);
    history.clear();
    history.visit(500);
    expect(await getPriorVisits(history, url, 505, log)).toEqual({ count: 1, firstVisitTime: 100, lastVisitTime: 100 });
  });

  it('同時に描き直しても、互いの取り込みを消さない', async () => {
    const storage = memoryStorage();
    const log = createVisitLog(storage);
    const history = fakeHistory(url);
    history.visit(100);
    history.visit(200);
    await Promise.all([getPriorVisits(history, url, 105, log), getPriorVisits(history, url, 205, log)]);
    expect(storage.data[visitLogKey('https://example.com/a')]).toMatchObject({ count: 2, through: 201 });
  });

  it('「消す」は拡張の訪問の記録だけを消し、他の保存内容は残す', async () => {
    const storage = memoryStorage({ settings: { backupKeep: 3 }, dismissed: [] });
    const log = createVisitLog(storage);
    const history = fakeHistory(url);
    history.visit(100);
    await getPriorVisits(history, url, 105, log);
    expect(Object.keys(storage.data)).toContain(visitLogKey('https://example.com/a'));

    expect(await log.clear()).toBe(1);
    expect(Object.keys(storage.data).sort()).toEqual(['dismissed', 'settings']);

    history.clear();
    history.visit(500);
    expect(await getPriorVisits(history, url, 505, log)).toEqual({ count: 0, firstVisitTime: null, lastVisitTime: null });
  });

  it('getKeys があればそれで記録を探す', async () => {
    const storage = memoryStorage({ [visitLogKey('https://example.com/a')]: { count: 1, first: 1, recent: [1], through: 2 }, settings: {} });
    storage.getKeys = async () => Object.keys(storage.data);
    storage.get = async () => {
      throw new Error('中身ごと読まない');
    };
    expect(await createVisitLog(storage).clear()).toBe(1);
    expect(Object.keys(storage.data)).toEqual(['settings']);
  });
});
