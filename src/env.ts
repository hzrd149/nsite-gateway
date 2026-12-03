import xbytes from "xbytes";
import {
  normalizeToPubkey,
  normalizeToSecretKey,
  relaySet,
} from "applesauce-core/helpers";
import { parseRelaySyncConfig } from "./helpers/relay-sync-config.ts";

function getList(name: string, fallback: string[] = []): string[] {
  const value = Deno.env.get(name);
  if (!value) return fallback;
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function checkLocalHttp(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Nostr relays to use for lookup and cache */
export const LOOKUP_RELAYS = relaySet(
  getList("LOOKUP_RELAYS", ["wss://user.kindpag.es/", "wss://purplepag.es/"]),
);

/** Extra nostr relays to use for loading site manifests */
export const NOSTR_RELAYS = relaySet(getList("NOSTR_RELAYS"));

export const RELAY_SYNC_CONFIG = parseRelaySyncConfig({
  RELAY_SYNC_TIMEOUT: Deno.env.get("RELAY_SYNC_TIMEOUT"),
  RELAY_SYNC_PROGRESS_TIMEOUT: Deno.env.get("RELAY_SYNC_PROGRESS_TIMEOUT"),
  RELAY_SYNC_LOOKBACK: Deno.env.get("RELAY_SYNC_LOOKBACK"),
});

const relaySyncInterval = Deno.env.get("RLEAY_SYNC_INTERVAL")?.trim();
const parsedRelaySyncInterval = relaySyncInterval
  ? parseInt(relaySyncInterval, 10)
  : undefined;
export const RLEAY_SYNC_INTERVAL: number | "live" = relaySyncInterval === "live"
  ? "live"
  : parsedRelaySyncInterval && parsedRelaySyncInterval > 0 &&
      Number.isFinite(parsedRelaySyncInterval)
  ? parsedRelaySyncInterval
  : 10 * 60;

const LOCAL_CACHE_RELAY = "ws://localhost:4869";
const LOCAL_BLOSSOM_PROXY = "http://localhost:24242";

export const CACHE_RELAYS = Deno.env.get("CACHE_RELAYS")
  ? getList("CACHE_RELAYS")
  : (await checkLocalHttp("http://localhost:4869"))
  ? [LOCAL_CACHE_RELAY]
  : undefined;

export const BLOSSOM_SERVERS = getList("BLOSSOM_SERVERS");

export const BLOSSOM_PROXY = Deno.env.get("BLOSSOM_PROXY")?.trim() ||
  ((await checkLocalHttp(LOCAL_BLOSSOM_PROXY))
    ? LOCAL_BLOSSOM_PROXY
    : undefined);

export const MAX_FILE_SIZE = Deno.env.get("MAX_FILE_SIZE")
  ? xbytes.parseSize(Deno.env.get("MAX_FILE_SIZE")!)
  : 128 * 1024 * 1024;

export const CACHE_PATH = Deno.env.get("CACHE_PATH");
export const CACHE_TIME = Deno.env.get("CACHE_TIME")
  ? parseInt(Deno.env.get("CACHE_TIME")!, 10)
  : 60 * 60;

/** Browser/shared-cache freshness in seconds; zero requires revalidation. */
const siteCacheMaxAge = Deno.env.get("SITE_CACHE_MAX_AGE")?.trim();
export const SITE_CACHE_MAX_AGE =
  siteCacheMaxAge === undefined || siteCacheMaxAge === ""
    ? 3600
    : Number(siteCacheMaxAge);
if (
  (siteCacheMaxAge && !/^\d+$/.test(siteCacheMaxAge)) ||
  !Number.isSafeInteger(SITE_CACHE_MAX_AGE) || SITE_CACHE_MAX_AGE < 0
) {
  throw new Error(
    "SITE_CACHE_MAX_AGE must be a non-negative integer in seconds",
  );
}

/** Show a temporary loading page to browsers while a cold site is fetched */
export const SITE_LOADING_PAGE =
  Deno.env.get("SITE_LOADING_PAGE")?.trim().toLowerCase() !== "false";

export const BLOB_SERVER_TTL = Deno.env.get("BLOB_SERVER_TTL")
  ? parseInt(Deno.env.get("BLOB_SERVER_TTL")!, 10)
  : 7 * 24 * 60 * 60;

export const BLOB_BAD_SOURCE_TTL = Deno.env.get("BLOB_BAD_SOURCE_TTL")
  ? parseInt(Deno.env.get("BLOB_BAD_SOURCE_TTL")!, 10)
  : 24 * 60 * 60;

function positiveInteger(name: string, fallback: number) {
  const raw = Deno.env.get(name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(name: string, fallback: number) {
  const raw = Deno.env.get(name)?.trim();
  const value = raw ? Number(raw) : fallback;
  if (
    (raw && !/^\d+$/.test(raw)) || !Number.isSafeInteger(value) || value < 0
  ) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

export const BLOB_CACHE_OPTIONS = {
  directory: Deno.env.get("BLOB_CACHE_DIR") || "./data/blobs",
  quota: positiveInteger("BLOB_CACHE_BYTES", 1024 ** 3),
  maxFileSize: MAX_FILE_SIZE,
  fills: positiveInteger("BLOB_CACHE_FILLS", 2),
  pending: positiveInteger("BLOB_CACHE_PENDING", 512),
  waiters: positiveInteger("BLOB_CACHE_WAITERS", 1024),
  perFillWaiters: positiveInteger("BLOB_CACHE_PER_FILL_WAITERS", 32),
  queueTimeout: positiveInteger("BLOB_QUEUE_TIMEOUT_MS", 120_000),
  sources: positiveInteger("BLOB_CACHE_SOURCES", 3),
  entries: positiveInteger("BLOB_CACHE_ENTRIES", 4096),
  readers: positiveInteger("BLOB_CACHE_READERS", 128),
  fillTimeout: positiveInteger("BLOB_FILL_TIMEOUT_MS", 10 * 60_000),
  stallTimeout: positiveInteger("BLOB_STALL_TIMEOUT_MS", 30_000),
  compressMaxSize: nonNegativeInteger(
    "BLOB_COMPRESS_MAX_BYTES",
    16 * 1024 ** 2,
  ),
};

export const PUBLIC_DOMAIN = Deno.env.get("PUBLIC_DOMAIN");

export const NSITE_HOST = Deno.env.get("NSITE_HOST") || "0.0.0.0";
export const NSITE_PORT = Deno.env.get("NSITE_PORT")
  ? parseInt(Deno.env.get("NSITE_PORT")!, 10)
  : 3000;
export const HOST = `${NSITE_HOST}:${NSITE_PORT}`;

export const ONION_HOST = Deno.env.get("ONION_HOST");

/** How long until the outboxes of a user should be re-checked (in seconds) */
export const OUTBOXES_STALE_TIME = Deno.env.get("OUTBOXES_STALE_TIME")
  ? parseInt(Deno.env.get("OUTBOXES_STALE_TIME")!, 10)
  : 60 * 60; // 1 hour

/** How long until the servers of a user should be re-checked (in seconds) */
export const SERVERS_STALE_TIME = Deno.env.get("SERVERS_STALE_TIME")
  ? parseInt(Deno.env.get("SERVERS_STALE_TIME")!, 10)
  : 60 * 60; // 1 hour

/** How long until a cached site manifest should be re-checked on its publisher's relays (in seconds) */
export const MANIFEST_STALE_TIME = Deno.env.get("MANIFEST_STALE_TIME")
  ? parseInt(Deno.env.get("MANIFEST_STALE_TIME")!, 10)
  : 5 * 60; // 5 minutes

export const PROFILES_STALE_TIME = Deno.env.get("PROFILES_STALE_TIME")
  ? parseInt(Deno.env.get("PROFILES_STALE_TIME")!, 10)
  : 60 * 60; // 1 hour

const CURATION_USER = Deno.env.get("CURATION_USER");

/** The pubkey of a user who is allowed to currate the what is shown on the home page */
export const CURATION_PUBKEY = normalizeToPubkey(
  Deno.env.get("CURATION_USER") || "",
);

/** The secret key of the curator if provided in nsec1 format */
export const CURRATION_NSEC = CURATION_USER?.startsWith("nsec1")
  ? normalizeToSecretKey(CURATION_USER)
  : undefined;

/** How often to re-fetch the curator mute list (kind 10000), in seconds */
export const CURATION_REFRESH = Deno.env.get("CURATION_REFRESH")
  ? parseInt(Deno.env.get("CURATION_REFRESH")!, 10)
  : 10 * 60;

/** How often the landing page, site list and author pages are rebuilt, in seconds */
const directoryRefresh = Deno.env.get("DIRECTORY_REFRESH")?.trim();
export const DIRECTORY_REFRESH = directoryRefresh
  ? Number(directoryRefresh)
  : 10 * 60;
if (!Number.isSafeInteger(DIRECTORY_REFRESH) || DIRECTORY_REFRESH < 10) {
  throw new Error(
    "DIRECTORY_REFRESH must be an integer number of seconds, at least 10",
  );
}

/** SQLite database for analytics, hit counts and other persistent stats */
export const STATS_PATH = Deno.env.get("STATS_PATH")?.trim() ||
  "./data/stats.db";

/** How long daily stats and serve-log records are kept, in days */
const statsRetention = Deno.env.get("STATS_RETENTION_DAYS")?.trim();
export const STATS_RETENTION_DAYS = statsRetention
  ? Number(statsRetention)
  : 90;
if (!Number.isSafeInteger(STATS_RETENTION_DAYS) || STATS_RETENTION_DAYS < 7) {
  throw new Error(
    "STATS_RETENTION_DAYS must be an integer number of days, at least 7",
  );
}
