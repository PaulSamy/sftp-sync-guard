// Per-key serial queue: tasks for the same key (a file path) run one after another,
// tasks for different keys run in parallel. A failed task doesn't block the next one.
export class KeyedQueue {
  private tails = new Map<string, Promise<unknown>>();
  private counts = new Map<string, number>();

  /** Queue `fn` behind every earlier task for `key`; resolves/rejects with its result. */
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    const result = prev.catch(() => undefined).then(fn);
    const tail: Promise<unknown> = result.catch(() => undefined).finally(() => {
      const n = (this.counts.get(key) ?? 1) - 1;
      if (n > 0) this.counts.set(key, n); else this.counts.delete(key);
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    this.tails.set(key, tail);
    return result;
  }

  /** True while a task for `key` is queued or running. */
  busy(key: string): boolean { return this.counts.has(key); }
}
