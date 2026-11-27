import { LINK_CONCURRENCY } from './link-status.js';

export class LinkCheckQueue {
  constructor({ check, onStart = () => {}, onResult = () => {}, concurrency = LINK_CONCURRENCY }) {
    this.check = check;
    this.onStart = onStart;
    this.onResult = onResult;
    this.concurrency = concurrency;
    this.urgent = [];
    this.background = [];
    this.queued = new Set();
    this.running = new Set();
    this.done = new Set();
    this.idleWaiters = [];
  }

  // 見えているカードを先に確かめたいので、後から見えたものも待ち行列の先頭へ割り込ませる。
  prioritize(items) {
    const fresh = items.filter((it) => !this.running.has(it.id) && !this.done.has(it.id));
    const ids = new Set(fresh.map((it) => it.id));
    this.urgent = [...fresh, ...this.urgent.filter((it) => !ids.has(it.id))];
    this.background = this.background.filter((it) => !ids.has(it.id));
    for (const it of fresh) this.queued.add(it.id);
    this.pump();
  }

  enqueue(items) {
    for (const it of items) {
      if (this.queued.has(it.id) || this.running.has(it.id) || this.done.has(it.id)) continue;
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
          this.done.add(item.id);
          this.pump();
          if (this.size === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
        });
    }
  }
}
