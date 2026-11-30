export type ManifestChecksOptions = {
  /** How long a network check of an address stays fresh, in milliseconds */
  staleTime: number;
  /** Minimum gap between checks forced by a missing path, in milliseconds */
  minInterval: number;
  /** Clock override for tests */
  now?: () => number;
};

/**
 * Tracks when each replaceable manifest address was last fetched from relays
 * and runs at most one fetch per address at a time.
 *
 * State is in memory only: the event store is too, so after a restart there is
 * no cached manifest that could be stale, and a missing entry counts as stale.
 */
export class ManifestChecks<T> {
  readonly #checked = new Map<string, number>();
  readonly #inflight = new Map<string, Promise<T>>();
  readonly #staleTime: number;
  readonly #minInterval: number;
  readonly #now: () => number;

  constructor(options: ManifestChecksOptions) {
    this.#staleTime = options.staleTime;
    this.#minInterval = options.minInterval;
    this.#now = options.now ?? Date.now;
  }

  /** Unix ms of the last finished check of an address */
  lastChecked(key: string): number | undefined {
    return this.#checked.get(key);
  }

  /** True if the address was checked within the stale time */
  isFresh(key: string): boolean {
    const checked = this.#checked.get(key);
    return checked !== undefined && checked > this.#now() - this.#staleTime;
  }

  /** True if a check of the address is running */
  isChecking(key: string): boolean {
    return this.#inflight.has(key);
  }

  /** True if a check should run now: stale, or forced and outside the minimum gap */
  shouldCheck(key: string, force = false): boolean {
    if (this.#inflight.has(key)) return false;
    if (!this.isFresh(key)) return true;
    if (!force) return false;
    const checked = this.#checked.get(key)!;
    return checked <= this.#now() - this.#minInterval;
  }

  /**
   * Runs a check, or joins the one already running for this address. The
   * address counts as checked when the check settles, even if it failed, so
   * unreachable relays are not queried on every request.
   */
  run(key: string, check: () => Promise<T>): Promise<T> {
    const running = this.#inflight.get(key);
    if (running) return running;

    const promise = (async () => {
      try {
        return await check();
      } finally {
        this.#checked.set(key, this.#now());
        this.#inflight.delete(key);
      }
    })();
    this.#inflight.set(key, promise);
    return promise;
  }
}
