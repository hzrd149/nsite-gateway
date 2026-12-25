/**
 * Runs lookups for alternative answers side by side. Resolves once all have
 * settled, or `graceMs` after the first one that found something, so an
 * alternative that doesn't exist can't hold up the one that does. Rejects only
 * when every lookup failed.
 */
export async function settleWithGrace<T>(
  lookups: Promise<T | undefined>[],
  graceMs: number,
): Promise<(T | undefined)[]> {
  const found: (T | undefined)[] = new Array(lookups.length).fill(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const grace = new Promise<void>((resolve) => {
      lookups.forEach((lookup, index) =>
        lookup.then((value) => {
          found[index] = value;
          if (value !== undefined) timer ??= setTimeout(resolve, graceMs);
        }, () => {})
      );
    });
    const settled = Promise.allSettled(lookups).then((results) => {
      const failed = results.filter((r) => r.status === "rejected");
      if (failed.length > 0 && failed.length === results.length) {
        throw failed[0].reason;
      }
    });
    await Promise.race([settled, grace]);
    return [...found];
  } finally {
    clearTimeout(timer);
  }
}
