/** Parse seconds strictly: reject typos rather than silently running unbounded work. */
export function parseRelaySyncConfig(env: Record<string, string | undefined>) {
  const seconds = (name: string, fallback: number, allowZero = false) => {
    const raw = env[name]?.trim();
    const value = raw ? Number(raw) : fallback;
    const max = allowZero ? Number.MAX_SAFE_INTEGER : 2_147_483;
    if (
      (raw && !/^\d+$/.test(raw)) || !Number.isSafeInteger(value) ||
      value < (allowZero ? 0 : 1) || value > max
    ) {
      throw new Error(
        `${name} must be an integer in seconds between ${
          allowZero ? 0 : 1
        } and ${max}`,
      );
    }
    return value;
  };
  return {
    totalTimeoutMs: seconds("RELAY_SYNC_TIMEOUT", 120) * 1000,
    progressTimeoutMs: seconds("RELAY_SYNC_PROGRESS_TIMEOUT", 15) * 1000,
    lookbackSeconds: seconds("RELAY_SYNC_LOOKBACK", 0, true),
  };
}

/**
 * Relay sync interval in seconds, or "live". RELAY_SYNC_INTERVAL takes
 * precedence; the misspelled RLEAY_SYNC_INTERVAL from earlier releases is still
 * read, with a deprecation warning. Invalid values keep the 600 second default.
 */
export function parseRelaySyncInterval(
  env: Record<string, string | undefined>,
): { interval: number | "live"; warning?: string } {
  const current = env.RELAY_SYNC_INTERVAL?.trim();
  const legacy = env.RLEAY_SYNC_INTERVAL?.trim();
  const raw = current || legacy;
  let warning: string | undefined;
  if (legacy && !current) {
    warning =
      "RLEAY_SYNC_INTERVAL is deprecated and will be removed in a future release; rename it to RELAY_SYNC_INTERVAL";
  } else if (legacy && current) {
    warning =
      "Both RELAY_SYNC_INTERVAL and the deprecated RLEAY_SYNC_INTERVAL are set; using RELAY_SYNC_INTERVAL";
  }
  if (raw === "live") return { interval: "live", warning };
  const parsed = raw ? parseInt(raw, 10) : undefined;
  const interval = parsed && parsed > 0 && Number.isFinite(parsed)
    ? parsed
    : 10 * 60;
  return { interval, warning };
}
