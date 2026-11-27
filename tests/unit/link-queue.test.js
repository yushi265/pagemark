import { describe, it, expect } from 'vitest';
import { LinkCheckQueue } from '../../extension/lib/link-queue.js';

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

describe('LinkCheckQueue', () => {
  it('同時実行は 6 件まで', async () => {
    let running = 0;
    let peak = 0;
    const gates = [];
    const q = new LinkCheckQueue({
      check: async () => {
        running++;
        peak = Math.max(peak, running);
        const d = deferred();
        gates.push(d);
        await d.promise;
        running--;
        return { state: 'ok' };
      },
    });
    q.enqueue(Array.from({ length: 20 }, (_, i) => ({ id: `b${i}` })));
    await Promise.resolve();
    expect(running).toBe(6);
    while (q.size > 0) {
      gates.splice(0).forEach((g) => g.resolve());
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(peak).toBe(6);
  });

  it('見えているカードを待ち行列の先頭へ割り込ませる', async () => {
    const order = [];
    const q = new LinkCheckQueue({ concurrency: 1, check: async (it) => order.push(it.id) });
    q.enqueue([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]);
    q.prioritize([{ id: 'd' }, { id: 'c' }]);
    await q.whenIdle();
    expect(order).toEqual(['a', 'd', 'c', 'b']);
  });

  it('一度確かめたものは再度並べない', async () => {
    const seen = [];
    const q = new LinkCheckQueue({ check: async (it) => seen.push(it.id) });
    q.enqueue([{ id: 'a' }]);
    await q.whenIdle();
    q.enqueue([{ id: 'a' }]);
    q.prioritize([{ id: 'a' }]);
    await q.whenIdle();
    expect(seen).toEqual(['a']);
  });

  it('確認処理が失敗しても結果を通知して先へ進む', async () => {
    const results = [];
    const q = new LinkCheckQueue({
      check: async (it) => {
        if (it.id === 'x') throw new Error('boom');
        return { state: 'ok' };
      },
      onResult: (it, result, error) => results.push([it.id, result?.state ?? null, error?.message ?? null]),
    });
    q.enqueue([{ id: 'x' }, { id: 'y' }]);
    await q.whenIdle();
    expect(results).toEqual(expect.arrayContaining([['x', null, 'boom'], ['y', 'ok', null]]));
  });
});

describe('LinkCheckQueue の鮮度', () => {
  it('確かめてから鮮度の期限を過ぎたものは並べ直せる', async () => {
    let t = 0;
    const seen = [];
    const q = new LinkCheckQueue({ check: async (it) => seen.push(it.id), freshMs: 1000, now: () => t });
    q.enqueue([{ id: 'a' }]);
    await q.whenIdle();
    t = 999;
    q.enqueue([{ id: 'a' }]);
    await q.whenIdle();
    t = 1000;
    q.prioritize([{ id: 'a' }]);
    await q.whenIdle();
    expect(seen).toEqual(['a', 'a']);
  });
});

describe('LinkCheckQueue の forget', () => {
  it('結果の処理の中で forget した項目は、すぐ並べ直せる', async () => {
    const seen = [];
    let q;
    q = new LinkCheckQueue({
      check: async (it) => seen.push(it.id),
      onResult: (it) => {
        if (seen.length === 1) q.forget(it.id);
      },
    });
    q.enqueue([{ id: 'a' }]);
    await q.whenIdle();
    q.enqueue([{ id: 'a' }]);
    await q.whenIdle();
    expect(seen).toEqual(['a', 'a']);
  });
});

describe('LinkCheckQueue と URL の差し替え', () => {
  it('同じ ID でも URL が変われば、確認済みでも並べ直す', async () => {
    const seen = [];
    const q = new LinkCheckQueue({ check: async (it) => seen.push(it.url) });
    q.enqueue([{ id: 'a', url: 'https://old.example/' }]);
    await q.whenIdle();
    q.enqueue([{ id: 'a', url: 'https://old.example/' }, { id: 'a', url: 'https://new.example/' }]);
    await q.whenIdle();
    expect(seen).toEqual(['https://old.example/', 'https://new.example/']);
  });
});

describe('LinkCheckQueue.retain', () => {
  it('条件に合わない待機分を確かめずに捨てる', async () => {
    const seen = [];
    const q = new LinkCheckQueue({ concurrency: 1, check: async (it) => seen.push(it.id) });
    q.enqueue([{ id: 'a', url: 'u' }, { id: 'b', url: 'u' }, { id: 'c', url: 'u' }]);
    q.retain((it) => it.id !== 'b');
    await q.whenIdle();
    expect(seen).toEqual(['a', 'c']);
  });
});
