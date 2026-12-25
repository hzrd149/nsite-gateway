import { BLOB_CACHE_OPTIONS } from "../env.ts";
import { isBlobHash, parseBlossomURL } from "../helpers/blossom.ts";
import logger from "../helpers/debug.ts";
import {
  decryptHashtreeBlob,
  type HashtreeFileChunk,
  MAX_HASHTREE_ENCRYPTED_BYTES,
  parseSingleByteRange,
  selectChunkSlices,
} from "../helpers/hashtree.ts";
import {
  createStrongEtag,
  hasMatchingIfNoneMatch,
} from "../helpers/http-cache.ts";
import {
  type BlobObservation,
  logFields,
  logValue,
} from "../helpers/request-log.ts";
import { onShutdown } from "../helpers/shutdown.ts";
import {
  CacheAdmissionError,
  VerifiedBlobCache,
} from "./verified-blob-cache.ts";
import {
  clearBadBlobSource,
  clearBlobServer,
  clearBlobServers,
  getBadBlobSource,
  getBlobServer,
  getBlobServers,
  setBadBlobSource,
  setBlobServer,
  setBlobServers,
} from "./cache.ts";

const log = logger.extend("blossom");
export const verifiedBlobCache = new VerifiedBlobCache(BLOB_CACHE_OPTIONS);
onShutdown(() => verifiedBlobCache.close());

function extractDomain(serverUrl: string): string {
  try {
    return new URL(serverUrl).hostname;
  } catch {
    return serverUrl.replace(/^https?:\/\//, "");
  }
}

function buildBud10QueryParams(allServers: string[], pubkey?: string): string {
  const params = new URLSearchParams();
  for (const server of allServers) params.append("xs", extractDomain(server));
  if (pubkey) params.append("as", pubkey);
  return params.toString();
}

export async function isBadBlobSource(
  pubkey: string,
  sha256: string,
  server: string,
) {
  return !!(await getBadBlobSource(pubkey, sha256, server));
}

async function filterBadBlobURLs(
  pubkey: string,
  sha256: string,
  urls: string[],
): Promise<string[]> {
  const checks = await Promise.all(
    urls.map(async (url) => ({
      url,
      blocked: !parseBlossomURL(url) ||
        await isBadBlobSource(pubkey, sha256, url),
    })),
  );
  return checks.filter((entry) => !entry.blocked).map((entry) => entry.url);
}

async function filterBadServers(
  pubkey: string,
  sha256: string,
  servers: string[],
): Promise<string[]> {
  const checks = await Promise.all(
    servers.map(async (server) => {
      if (!parseBlossomURL(server)) return { server, blocked: true };
      const url = new URL(sha256, server).toString();
      return { server, blocked: await isBadBlobSource(pubkey, sha256, url) };
    }),
  );
  return checks.filter((entry) => !entry.blocked).map((entry) => entry.server);
}

export async function markBadBlobSource(
  pubkey: string,
  sha256: string,
  server: string,
  reason = "hash_mismatch",
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await setBadBlobSource(pubkey, sha256, server, reason);

  signal?.throwIfAborted();
  const cached = await getBlobServer(pubkey, sha256);
  signal?.throwIfAborted();
  if (cached === server) await clearBlobServer(pubkey, sha256);

  signal?.throwIfAborted();
  await clearBlobServers(pubkey, sha256);
}

async function markGoodBlobSource(
  pubkey: string,
  sha256: string,
  server: string,
) {
  await clearBadBlobSource(pubkey, sha256, server);
}

export async function findBlobURLs(
  sha256: string,
  servers: string[],
  options: { pubkey: string; blossomProxy?: string; signal?: AbortSignal },
): Promise<string[]> {
  if (!isBlobHash(sha256)) return [];
  const { pubkey, blossomProxy, signal } = options;
  signal?.throwIfAborted();
  const cached = await getBlobServers(pubkey, sha256);
  signal?.throwIfAborted();
  if (cached) {
    const filtered = await filterBadBlobURLs(pubkey, sha256, cached);
    signal?.throwIfAborted();
    if (filtered.length !== cached.length) {
      await setBlobServers(pubkey, sha256, filtered);
    }
    return filtered;
  }

  const availableServers = await filterBadServers(pubkey, sha256, servers);
  signal?.throwIfAborted();

  const ordered: string[] = [];
  const seen = new Set<string>();

  let proxyUrlString: string | undefined;
  if (blossomProxy && parseBlossomURL(blossomProxy)) {
    try {
      const proxyUrl = new URL(sha256, blossomProxy);
      const queryParams = buildBud10QueryParams(availableServers, pubkey);
      if (queryParams) proxyUrl.search = queryParams;
      const candidate = proxyUrl.toString();
      if (!(await isBadBlobSource(pubkey, sha256, candidate))) {
        proxyUrlString = candidate;
      }
    } catch (error) {
      log.extend(sha256.slice(0, 6))(
        `Failed to build BLOSSOM_PROXY URL: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  if (proxyUrlString) {
    ordered.push(proxyUrlString);
    seen.add(proxyUrlString);
  }

  for (const server of availableServers) {
    const url = new URL(sha256, server).toString();
    if (seen.has(url)) continue;
    seen.add(url);
    ordered.push(url);
  }

  signal?.throwIfAborted();
  await setBlobServers(pubkey, sha256, ordered);
  return ordered;
}

export async function streamBlob(
  sha256: string,
  servers: string[],
  init: {
    method?: string;
    headers?: HeadersInit;
    pubkey: string;
    blossomProxy?: string;
    signal?: AbortSignal;
    observation?: BlobObservation;
    /** The path's media type compresses well; negotiate a content coding */
    encodable?: boolean;
    /** Called with the source URL that filled the cache for this blob */
    onSource?: (server: string) => void;
  },
): Promise<Response | undefined> {
  if (!isBlobHash(sha256)) return undefined;
  const { pubkey } = init;
  try {
    return await verifiedBlobCache.response(sha256, {
      publisher: pubkey,
      method: init.method,
      headers: init.headers,
      signal: init.signal,
      observation: init.observation,
      encodable: init.encodable,
      sources: async (signal) => {
        const urls = await findBlobURLs(sha256, servers, { ...init, signal });
        signal.throwIfAborted();
        const cached = await getBlobServer(pubkey, sha256);
        signal.throwIfAborted();
        const preferred = cached && parseBlossomURL(cached) &&
            !(await isBadBlobSource(pubkey, sha256, cached))
          ? cached
          : undefined;
        // A preferred source is only an ordering hint, never a verification exemption.
        signal.throwIfAborted();
        await clearBlobServer(pubkey, sha256);
        return preferred
          ? [preferred, ...urls.filter((url) => url !== preferred)]
          : urls;
      },
      good: async (source, signal) => {
        signal.throwIfAborted();
        await markGoodBlobSource(pubkey, sha256, source);
        signal.throwIfAborted();
        await setBlobServer(pubkey, sha256, source);
        init.onSource?.(source);
      },
      bad: (source, signal) =>
        markBadBlobSource(pubkey, sha256, source, "hash_mismatch", signal),
    });
  } catch (error) {
    if (error instanceof CacheAdmissionError) {
      log(
        "Admission rejected: %s; %s",
        logValue(error),
        logFields(verifiedBlobCache.metrics),
      );
      return new Response("Verified cache busy; retry later.", {
        status: 503,
        headers: { "Retry-After": "5", "Cache-Control": "no-store" },
      });
    }
    if (init.signal?.aborted) throw error;
    log("Cache fill failed: %s", logValue(error));
    return undefined;
  }
}

/**
 * Fetches a verified Blossom blob into memory (bounded by `maxBytes`) for
 * decoding small Hashtree manifests.
 */
export async function readVerifiedBlobBytes(
  sha256: string,
  servers: string[],
  init: {
    pubkey: string;
    blossomProxy?: string;
    signal?: AbortSignal;
    observation?: BlobObservation;
    maxBytes: number;
    onSource?: (server: string) => void;
  },
): Promise<Uint8Array | undefined> {
  const response = await streamBlob(sha256, servers, {
    method: "GET",
    pubkey: init.pubkey,
    blossomProxy: init.blossomProxy,
    signal: init.signal,
    observation: init.observation,
    encodable: false,
    onSource: init.onSource,
  });
  if (!response) return undefined;
  if (response.status !== 200) {
    await response.body?.cancel();
    return undefined;
  }
  const declaredLength = Number(
    response.headers.get("content-length") ?? "NaN",
  );
  if (Number.isFinite(declaredLength) && declaredLength > init.maxBytes) {
    await response.body?.cancel();
    return undefined;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > init.maxBytes) return undefined;
  return bytes;
}

/** An object that matches its hash but not what the Hashtree says about it */
export class InvalidHashtreeObjectError extends Error {}

/**
 * Streams a Hashtree file from verified Blossom chunks, decrypting encrypted
 * ones, with support for HEAD, ETag revalidation, and single byte ranges.
 * Rejects with InvalidHashtreeObjectError when the first chunk needed can't be
 * decrypted or has the wrong size.
 */
export async function streamChunkedFile(
  fileHash: string,
  chunks: readonly HashtreeFileChunk[],
  totalSize: number,
  servers: string[],
  init: {
    method?: string;
    headers?: HeadersInit;
    pubkey: string;
    blossomProxy?: string;
    signal?: AbortSignal;
    observation?: BlobObservation;
    onSource?: (server: string) => void;
  },
): Promise<Response | undefined> {
  const method = init.method === "HEAD" ? "HEAD" : "GET";
  const incoming = new Headers(init.headers);
  const etag = createStrongEtag(fileHash);
  const baseHeaders = new Headers({
    "accept-ranges": "bytes",
    etag,
  });

  if (hasMatchingIfNoneMatch(incoming, etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  let start = 0;
  let end = totalSize > 0 ? totalSize - 1 : -1;
  let status = 200;

  const rangeHeader = incoming.get("range");
  const ifRange = incoming.get("if-range");
  const rangeAllowed = method !== "HEAD" &&
    rangeHeader !== null &&
    (!ifRange || ifRange.trim() === etag);

  if (rangeAllowed) {
    const parsed = parseSingleByteRange(rangeHeader, totalSize);
    if (parsed === "unsatisfiable") {
      baseHeaders.set("content-range", `bytes */${totalSize}`);
      return new Response(null, { status: 416, headers: baseHeaders });
    }
    if (parsed !== "none") {
      start = parsed.start;
      end = parsed.end;
      status = 206;
      baseHeaders.set("content-range", `bytes ${start}-${end}/${totalSize}`);
    }
  }

  const contentLength = end >= start ? end - start + 1 : 0;
  baseHeaders.set("content-length", String(contentLength));

  if (method === "HEAD" || contentLength === 0) {
    return new Response(null, { status, headers: baseHeaders });
  }

  const slices = selectChunkSlices(chunks, start, end);
  if (slices.length === 0) {
    return new Response(null, { status, headers: baseHeaders });
  }

  /** Decrypts a whole chunk, since AES-GCM can't authenticate part of one */
  async function openEncryptedSlice(
    slice: typeof slices[number],
    key: string,
  ): Promise<Response | undefined> {
    const stored = await readVerifiedBlobBytes(slice.sha256, servers, {
      pubkey: init.pubkey,
      blossomProxy: init.blossomProxy,
      signal: init.signal,
      observation: init.observation,
      maxBytes: MAX_HASHTREE_ENCRYPTED_BYTES,
      onSource: init.onSource,
    });
    if (!stored) return undefined;
    let plaintext: Uint8Array<ArrayBuffer>;
    try {
      plaintext = await decryptHashtreeBlob(stored, key, {
        expectedSize: slice.chunkSize,
        maxSize: MAX_HASHTREE_ENCRYPTED_BYTES,
      });
    } catch (error) {
      throw new InvalidHashtreeObjectError(
        `Could not decrypt ${slice.sha256}`,
        { cause: error },
      );
    }
    if (plaintext.length !== slice.chunkSize) {
      throw new InvalidHashtreeObjectError(
        `${slice.sha256} does not match its link size`,
      );
    }
    return new Response(
      plaintext.subarray(slice.sliceStart, slice.sliceEnd + 1),
    );
  }

  async function openSlice(
    slice: typeof slices[number],
  ): Promise<Response | undefined> {
    if (slice.key) return await openEncryptedSlice(slice, slice.key);
    const expectedLength = slice.sliceEnd - slice.sliceStart + 1;
    const headers = new Headers();
    if (slice.sliceStart > 0 || slice.sliceEnd < slice.chunkSize - 1) {
      headers.set("range", `bytes=${slice.sliceStart}-${slice.sliceEnd}`);
    }
    const chunkResponse = await streamBlob(slice.sha256, servers, {
      method: "GET",
      headers,
      pubkey: init.pubkey,
      blossomProxy: init.blossomProxy,
      signal: init.signal,
      observation: init.observation,
      encodable: false,
      onSource: init.onSource,
    });
    if (!chunkResponse) return undefined;
    if (chunkResponse.status >= 500) return chunkResponse;
    if (chunkResponse.status !== 200 && chunkResponse.status !== 206) {
      await chunkResponse.body?.cancel();
      return undefined;
    }
    const actualLength = Number(
      chunkResponse.headers.get("content-length") ?? "NaN",
    );
    if (actualLength !== expectedLength) {
      await chunkResponse.body?.cancel();
      return undefined;
    }
    return chunkResponse;
  }

  // Open only the first chunk before committing headers so immediate failures
  // return 502/503 cleanly while holding at most one cache reader at a time.
  const firstResponse = await openSlice(slices[0]);
  if (!firstResponse) return undefined;
  if (firstResponse.status >= 500) return firstResponse;

  let sliceIndex = 0;
  let currentResponse: Response | undefined = firstResponse;
  let currentReader: ReadableStreamDefaultReader<Uint8Array> | undefined =
    firstResponse.body?.getReader();

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (!currentReader) {
          sliceIndex++;
          if (sliceIndex >= slices.length) {
            controller.close();
            return;
          }
          const next = await openSlice(slices[sliceIndex]);
          if (!next || next.status >= 500) {
            await next?.body?.cancel();
            controller.error(
              new Error(`Missing chunk ${slices[sliceIndex].sha256}`),
            );
            return;
          }
          currentResponse = next;
          currentReader = next.body?.getReader();
          if (!currentReader) continue;
        }
        const { done, value } = await currentReader.read();
        if (done) {
          currentReader.releaseLock();
          currentReader = undefined;
          currentResponse = undefined;
          continue;
        }
        if (value && value.length > 0) {
          controller.enqueue(value);
          return;
        }
      }
    },
    async cancel() {
      if (currentReader) {
        await currentReader.cancel().catch(() => {});
        currentReader.releaseLock();
        currentReader = undefined;
      } else if (currentResponse) {
        await currentResponse.body?.cancel().catch(() => {});
      }
      currentResponse = undefined;
    },
  });

  return new Response(body, { status, headers: baseHeaders });
}
