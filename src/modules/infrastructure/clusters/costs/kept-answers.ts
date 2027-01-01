interface Kept<T> {
  value?: T;
  at: number;
  failedAt: number;
  loading?: Promise<void>;
  /** Somebody already waited for this reading as long as they could. */
  overdue: boolean;
}

/**
 * Answers of a provider, read once for everybody who asks at the same time. A
 * reading that failed is left alone for a while, and a slow one keeps going
 * after its callers stopped waiting, so that the next ones find it. An answer
 * with something missing is asked again as soon as a failed one.
 */
export class KeptAnswers<T> {
  private readonly kept = new Map<string, Kept<T>>();

  constructor(
    private readonly keptMs: number,
    private readonly retryMs: number,
    private readonly failed: (key: string, error: Error) => void,
    private readonly isWhole: (value: T) => boolean = () => true,
  ) {}

  /** Undefined when nothing was ever read, or not within `waitMs`. */
  async get(
    key: string,
    read: () => Promise<T>,
    waitMs?: number,
  ): Promise<T | undefined> {
    const one = this.entry(key);
    const now = Date.now();
    if (!one.loading) {
      const fresh = one.at > 0 && now - one.at < this.keptMs;
      const resting = one.failedAt > 0 && now - one.failedAt < this.retryMs;
      if (fresh || resting) return one.value;
      one.loading = this.load(key, one, read);
    }
    if (waitMs === undefined) await one.loading;
    else if (!one.overdue) await this.within(one, one.loading, waitMs);
    return one.value;
  }

  private entry(key: string): Kept<T> {
    const known = this.kept.get(key);
    if (known) return known;
    const fresh: Kept<T> = { at: 0, failedAt: 0, overdue: false };
    this.kept.set(key, fresh);
    return fresh;
  }

  private async load(
    key: string,
    one: Kept<T>,
    read: () => Promise<T>,
  ): Promise<void> {
    try {
      one.value = await read();
      const spared = this.isWhole(one.value) ? 0 : this.keptMs - this.retryMs;
      one.at = Date.now() - spared;
      one.failedAt = 0;
    } catch (error) {
      one.failedAt = Date.now();
      this.failed(key, error as Error);
    } finally {
      one.loading = undefined;
      one.overdue = false;
    }
  }

  private async within(
    one: Kept<T>,
    loading: Promise<void>,
    waitMs: number,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        one.overdue = one.loading === loading;
        resolve();
      }, waitMs);
    });
    await Promise.race([loading, limit]);
    clearTimeout(timer);
  }
}
