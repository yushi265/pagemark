import { LINK_CONCURRENCY, LINK_FRESH_MS } from './link-status.js';

export class LinkCheckQueue {
  constructor({ check, onStart = () => {}, onResult = () => {}, concurrency = LINK_CONCURRENCY, freshMs = LINK_FRESH_MS, now = () => Date.now() }) {
    this.freshMs = freshMs;
    this.now = now;
    this.check = check;
    this.onStart = onStart;
    this.onResult = onResult;
    this.concurrency = concurrency;
    this.urgent = [];
    this.background = [];
    this.queued = new Set();
    this.running = new Set();
    this.done = new Map();
    this.idleWaiters = [];
  }

  // 結果を保存できなかった項目を描画のたびに確かめ直さないよう、確かめた時刻を覚えて鮮度の期限まで並べない。
  recentlyDone(id) {
    const at = this.done.get(id);
    return at !== undefined && this.now() - at < this.freshMs;
  }

  // 末尾に足すだけだと、先に積んだ見えないカードの確認が終わるまで見えているカードが待たされる。
  prioritize(items) {
    const fresh = items.filter((it) => !this.running.has(it.id) && !this.recentlyDone(it.id));
    const ids = new Set(fresh.map((it) => it.id));
    this.urgent = [...fresh, ...this.urgent.filter((it) => !ids.has(it.id))];
    this.background = this.background.filter((it) => !ids.has(it.id));
    for (const it of fresh) this.queued.add(it.id);
    this.pump();
  }

  enqueue(items) {
    for (const it of items) {
      if (this.queued.has(it.id) || this.running.has(it.id) || this.recentlyDone(it.id)) continue;
      this.queued.add(it.id);
      this.background.push(it);
    }
    this.pump();
  }

  forget(id) {
    this.done.delete(id);
  }

  get size() {
    return this.urgent.length + this.background.length + this.running.size;
  }

  whenIdle() {
    if (this.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  pump() {
    while (this.running.size < this.concurrency) {
      const item = this.urgent.shift() ?? this.background.shift();
      if (!item) break;
      this.queued.delete(item.id);
      this.running.add(item.id);
      this.onStart(item);
      Promise.resolve()
        .then(() => this.check(item))
        .then(
          (result) => this.onResult(item, result, null),
          (error) => this.onResult(item, null, error),
        )
        .finally(() => {
          this.running.delete(item.id);
          this.done.set(item.id, this.now());
          this.pump();
          if (this.size === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
        });
    }
  }
}
