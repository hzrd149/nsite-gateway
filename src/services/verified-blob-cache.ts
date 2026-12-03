import { createHash } from "node:crypto";
import { resolve } from "@std/path";
import {
  fetchBlossom,
  isBlobHash,
  parseBlossomURL,
} from "../helpers/blossom.ts";
import {
  acceptedCodings,
  CODING_SUFFIX,
  type ContentCoding,
  MIN_COMPRESSIBLE_SIZE,
} from "../helpers/content-coding.ts";
import { hasMatchingIfNoneMatch } from "../helpers/http-cache.ts";
import { type BlobObservation, logValue } from "../helpers/request-log.ts";
import type {
  CompressionResult,
  CompressionTask,
} from "./compression-worker.ts";

export class CacheAdmissionError extends Error {}
export class BlobIntegrityError extends Error {}

/** Stop waiting, but observe late rejection and never run an already-aborted callback. */
async function cancellable<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal?.reason ?? new Error("Aborted"));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
  const operation = Promise.resolve().then(() => {
    signal?.throwIfAborted();
    return run();
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export interface VerifiedCacheOptions {
  directory: string;
  quota: number;
  maxFileSize: number;
  fills: number;
  pending: number;
  waiters: number;
  perFillWaiters: number;
  queueTimeout: number;
  sources: number;
  entries: number;
  readers: number;
  fillTimeout: number;
  stallTimeout: number;
  /** Largest blob to store compressed copies of; 0 or absent disables. */
  compressMaxSize?: number;
}

/** Queued background compressions; further requests skip until it drains. */
const COMPRESSION_QUEUE = 256;

/** A compressed copy is kept only when it is smaller than this share. */
const COMPRESSION_KEEP_RATIO = 0.9;

interface Entry {
  size: number;
  pins: number;
  /** Stored copy size per coding; 0 records an attempt not worth keeping. */
  encoded?: Map<ContentCoding, number>;
}
interface Job {
  queueTimer?: ReturnType<typeof setTimeout>;
  verificationMs: number;
  verificationStarted?: number;
  verificationAttempted: boolean;
  hash: string;
  publisher: string;
  controller: AbortController;
  waiters: number;
  run: () => Promise<boolean>;
  promise: Promise<boolean>;
  resolve: (ok: boolean) => void;
  reject: (error: unknown) => void;
  entry?: Entry;
  retiring: boolean;
  retired: Promise<void>;
  retire: () => void;
}
export interface BlobRequest {
  observation?: BlobObservation;
  publisher: string;
  method?: string;
  headers?: HeadersInit;
  signal?: AbortSignal;
  /** The route's media type compresses well, so negotiate a content coding. */
  encodable?: boolean;
  sources: (signal: AbortSignal) => Promise<string[]>;
  good?: (source: string, signal: AbortSignal) => Promise<void>;
  bad?: (source: string, signal: AbortSignal) => Promise<void>;
}

/**
 * One process owns a private, trusted directory. Only *.blob names are committed
 * verified content; *.tmp are never readable through this API. A full maximum-
 * file reservation is held until promotion or successful unlink, including retry
 * attempts. Filesystem accounting is serialized; failed cleanup closes admission.
 */
export class VerifiedBlobCache {
  readonly metrics = {
    hits: 0,
    misses: 0,
    fills: 0,
    failures: 0,
    corrupt: 0,
    evictions: 0,
    rejected: 0,
    bytes: 0,
    reserved: 0,
    active: 0,
    pending: 0,
    waiters: 0,
    readers: 0,
    readerWaiters: 0,
    compressions: 0,
    compressionFailures: 0,
    encoded: 0,
  };
  private entries = new Map<string, Entry>();
  private jobs = new Map<string, Job>();
  private queue: Job[] = [];
  private publishers: string[] = [];
  // Includes requests waiting for a retiring job, not just its current followers.
  private hashWaiters = new Map<string, number>();
  private readerQueue: Array<{ grant: () => void; cancel: () => void }> = [];
  private lock: Deno.FsFile;
  private mutation = Promise.resolve();
  private closed = false;
  private broken = false;
  private directory: string;
  private readClosers = new Set<() => void>();
  private compressionQueue: Array<
    { hash: string; entry: Entry; coding: ContentCoding }
  > = [];
  private compressionKeys = new Set<string>();
  private compressing?: Promise<void>;
  private worker?: Worker;
  private workerTasks = new Map<
    number,
    { resolve: (result: CompressionResult) => void; reject: (e: Error) => void }
  >();
  private nextTaskId = 0;

  constructor(readonly options: VerifiedCacheOptions) {
    for (const [name, value] of Object.entries(options)) {
      if (
        name !== "directory" &&
        (!Number.isSafeInteger(value) ||
          Number(value) < (name === "compressMaxSize" ? 0 : 1))
      ) {
        throw new Error(`Invalid disk cache option: ${name}`);
      }
    }
    if (options.maxFileSize > options.quota) {
      throw new Error("MAX_FILE_SIZE must fit within BLOB_CACHE_BYTES");
    }
    this.directory = resolve(options.directory);
    Deno.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const stat = Deno.lstatSync(this.directory);
    if (
      !stat.isDirectory || stat.isSymlink ||
      stat.uid !== Deno.uid() || ((stat.mode ?? 0) & 0o077) !== 0
    ) {
      throw new Error("Blob cache must be an owned, private (0700) directory");
    }
    const lockPath = `${this.directory}/.lock`;
    try {
      const info = Deno.lstatSync(lockPath);
      if (!info.isFile || info.isSymlink || info.nlink !== 1) {
        throw new Error("Unsafe blob cache lock");
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    this.lock = Deno.openSync(lockPath, {
      create: true,
      read: true,
      write: true,
      mode: 0o600,
    });
    try {
      if (!this.lock.tryLockSync(true)) {
        throw new Error("Blob cache directory is already in use");
      }
      // Compressed copies attach after the scan, once their blob is known.
      const variants: Array<
        { path: string; hash: string; coding: ContentCoding; size: number }
      > = [];
      // Streaming scan keeps metadata bounded even after limits are reduced.
      for (const file of Deno.readDirSync(this.directory)) {
        if (file.name === ".lock") continue;
        const path = `${this.directory}/${file.name}`;
        const info = Deno.lstatSync(path);
        if (
          !info.isFile || info.isSymlink || info.nlink !== 1 ||
          info.uid !== Deno.uid()
        ) {
          throw new Error(`Unsafe blob cache entry: ${file.name}`);
        }
        if (/^[0-9a-f-]+\.tmp$/.test(file.name)) {
          Deno.removeSync(path);
        } else if (/^[0-9a-f]{64}\.blob$/.test(file.name)) {
          if (
            info.size > options.maxFileSize ||
            this.entries.size >= options.entries ||
            this.metrics.bytes + info.size > options.quota
          ) {
            Deno.removeSync(path);
          } else {
            this.entries.set(file.name.slice(0, 64), {
              size: info.size,
              pins: 0,
            });
            this.metrics.bytes += info.size;
          }
        } else if (/^[0-9a-f]{64}\.(br|gz)$/.test(file.name)) {
          variants.push({
            path,
            hash: file.name.slice(0, 64),
            coding: file.name.endsWith(".br") ? "br" : "gzip",
            size: info.size,
          });
        } else {
          throw new Error(`Unexpected blob cache entry: ${file.name}`);
        }
      }
      for (const variant of variants) {
        const entry = this.entries.get(variant.hash);
        if (
          !entry || variant.size >= entry.size ||
          this.metrics.bytes + variant.size > options.quota
        ) {
          Deno.removeSync(variant.path);
          continue;
        }
        entry.encoded ??= new Map();
        entry.encoded.set(variant.coding, variant.size);
        this.metrics.bytes += variant.size;
      }
    } catch (error) {
      this.lock.close();
      throw error;
    }
  }

  private path(hash: string) {
    return `${this.directory}/${hash}.blob`;
  }

  private variantPath(hash: string, coding: ContentCoding) {
    return `${this.directory}/${hash}.${CODING_SUFFIX[coding]}`;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutation;
    let release!: () => void;
    this.mutation = new Promise<void>((resolve) => release = resolve);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private reject(message: string): never {
    this.metrics.rejected++;
    throw new CacheAdmissionError(message);
  }

  private async makeRoom(bytes: number, entry = false) {
    while (
      this.metrics.bytes + this.metrics.reserved + bytes > this.options.quota ||
      (entry && this.entries.size >= this.options.entries)
    ) {
      const victim = [...this.entries].find(([, value]) => value.pins === 0);
      if (!victim) this.reject("Disk cache is pinned or fully reserved");
      // Remove metadata first: no new reader can pin a file being unlinked.
      const [hash, value] = victim;
      this.entries.delete(hash);
      let encodedBytes = 0;
      try {
        for (const [coding, size] of value.encoded ?? []) {
          if (!size) continue;
          await Deno.remove(this.variantPath(hash, coding));
          encodedBytes += size;
        }
        await Deno.remove(this.path(hash));
      } catch (error) {
        this.broken = true;
        throw error;
      }
      this.metrics.bytes -= value.size + encodedBytes;
      this.metrics.evictions++;
    }
  }

  private startJobs() {
    while (
      !this.closed && this.metrics.active < this.options.fills &&
      this.queue.length
    ) {
      const publisher = this.publishers[0];
      const job = this.queue.find((job) => job.publisher === publisher)!;
      this.dequeue(job);
      // Rotate after each dispatch, retaining FIFO order within a publisher.
      if (this.publishers[0] === publisher) {
        this.publishers.push(this.publishers.shift()!);
      }
      this.metrics.active++;
      void job.run().then(job.resolve, job.reject).finally(() => {
        this.releaseJobPin(job);
        if (this.jobs.get(job.hash) === job) this.jobs.delete(job.hash);
        this.metrics.active--;
        job.retire();
        this.startJobs();
      });
    }
  }

  private dequeue(job: Job) {
    clearTimeout(job.queueTimer);
    const index = this.queue.indexOf(job);
    if (index === -1) return;
    this.queue.splice(index, 1);
    if (!this.queue.some((other) => other.publisher === job.publisher)) {
      this.publishers = this.publishers.filter((p) => p !== job.publisher);
    }
    this.metrics.pending = this.queue.length;
  }

  private newJob(hash: string, request: BlobRequest): Job {
    if (this.closed || this.broken) this.reject("Disk cache unavailable");
    if (
      this.metrics.active >= this.options.fills &&
      this.queue.length >= this.options.pending
    ) this.reject("Fill queue full");
    let resolve!: Job["resolve"];
    let reject!: Job["reject"];
    const promise = new Promise<boolean>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    // A disconnected last waiter must not leave an unhandled rejection.
    void promise.catch(() => {});
    let retire!: () => void;
    const retired = new Promise<void>((resolve) => retire = resolve);
    const job: Job = {
      verificationMs: 0,
      verificationAttempted: false,
      hash,
      publisher: request.publisher,
      controller: new AbortController(),
      waiters: 0,
      promise,
      resolve,
      reject,
      retiring: false,
      retired,
      retire,
      run: () => this.fill(hash, request, job),
    };
    job.controller.signal.addEventListener("abort", () => {
      job.retiring = true;
    }, { once: true });
    this.jobs.set(hash, job);
    if (!this.publishers.includes(job.publisher)) {
      this.publishers.push(job.publisher);
    }
    this.queue.push(job);
    job.queueTimer = setTimeout(() => {
      this.dequeue(job);
      this.jobs.delete(hash);
      job.controller.abort();
      this.metrics.rejected++;
      job.reject(new CacheAdmissionError("Fill queue deadline"));
      job.retire();
    }, this.options.queueTimeout);
    this.metrics.pending = this.queue.length;
    this.startJobs();
    return job;
  }

  private async wait(job: Job, signal?: AbortSignal) {
    job.waiters++;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal?.reason ?? new Error("Request aborted"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
    try {
      const ok = await Promise.race([job.promise, cancelled]);
      if (ok && job.entry) {
        // Transfer a pin to this request before its continuation can yield.
        job.entry.pins++;
        return job.entry;
      }
      return undefined;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (--job.waiters === 0) {
        // Keep the hash occupied until all disk cleanup has actually finished.
        job.retiring = true;
        this.releaseJobPin(job);
        const index = this.queue.indexOf(job);
        if (index !== -1) {
          this.dequeue(job);
          this.jobs.delete(job.hash);
          job.resolve(false);
          job.retire();
        }
        job.controller.abort();
      }
    }
  }

  private releaseJobPin(job: Job) {
    if (job.waiters === 0 && job.entry) {
      job.entry.pins--;
      job.entry = undefined;
    }
  }

  private async waitRetired(job: Job, signal?: AbortSignal) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      this.metrics.rejected++;
      controller.abort(new CacheAdmissionError("Retiring fill queue deadline"));
    }, this.options.queueTimeout);
    try {
      await cancellable(
        () => job.retired,
        signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async hint(
    callback: BlobRequest["good"],
    source: string,
    fillSignal: AbortSignal,
  ) {
    if (!callback) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([fillSignal, controller.signal]);
    const timer = setTimeout(
      () => controller.abort(new Error("Hint deadline")),
      this.options.stallTimeout,
    );
    try {
      await cancellable(() => callback(source, signal), signal);
    } catch {
      // Hints cannot hold verified bytes, temporary files or admission forever.
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async fill(hash: string, request: BlobRequest, job: Job) {
    const controller = job.controller;
    const timer = setTimeout(
      () => controller.abort(new Error("Fill deadline")),
      this.options.fillTimeout,
    );
    let reserved = false;
    this.metrics.fills++;
    try {
      await this.exclusive(async () => {
        if (this.broken || this.closed) this.reject("Disk cache unavailable");
        controller.signal.throwIfAborted();
        await this.makeRoom(this.options.maxFileSize);
        this.metrics.reserved += this.options.maxFileSize;
        reserved = true;
      });
      const sources = (await cancellable(() =>
        request.sources(controller.signal), controller.signal)).slice(
          0,
          this.options.sources,
        );
      for (const source of sources) {
        controller.signal.throwIfAborted();
        const attempt = new AbortController();
        const signal = AbortSignal.any([controller.signal, attempt.signal]);
        let stalled: ReturnType<typeof setTimeout> | undefined;
        const resetStall = () => {
          clearTimeout(stalled);
          stalled = setTimeout(
            () =>
              attempt.abort(new Error("Upstream stalled")),
            this.options.stallTimeout,
          );
        };
        const temporary = `${this.directory}/${crypto.randomUUID()}.tmp`;
        let file: Deno.FsFile | undefined;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let created = false;
        try {
          resetStall();
          const response = await fetchBlossom(source, {
            method: "GET",
            headers: { "Accept-Encoding": "identity" },
            signal,
          });
          reader = response.body?.getReader();
          const encoding = response.headers.get("content-encoding");
          const length = response.headers.get("content-length");
          if (
            response.status !== 200 || !reader ||
            (encoding && encoding.toLowerCase() !== "identity") ||
            (length !== null && (!/^\d+$/.test(length) ||
              !Number.isSafeInteger(Number(length)) ||
              Number(length) > this.options.maxFileSize))
          ) {
            throw new Error("Unusable upstream status, encoding, or size");
          }
          file = await Deno.open(temporary, {
            createNew: true,
            write: true,
            mode: 0o600,
          });
          created = true;
          job.verificationAttempted = true;
          job.verificationStarted = performance.now();
          const digest = createHash("sha256");
          let size = 0;
          while (true) {
            resetStall();
            const { value, done } = await reader.read();
            signal.throwIfAborted();
            if (done) {
              break;
            }
            size += value.byteLength;
            if (size > this.options.maxFileSize) {
              throw new Error("Blob exceeds MAX_FILE_SIZE");
            }
            digest.update(value);
            let offset = 0;
            while (offset < value.byteLength) {
              offset += await file.write(value.subarray(offset));
            }
          }
          clearTimeout(stalled);
          if (digest.digest("hex") !== hash) {
            throw new BlobIntegrityError("SHA256 mismatch");
          }
          if (length !== null && Number(length) !== size) {
            throw new Error("Truncated upstream body");
          }
          job.verificationMs += performance.now() - job.verificationStarted;
          job.verificationStarted = undefined;
          await file.sync();
          file.close();
          file = undefined;
          await this.exclusive(async () => {
            signal.throwIfAborted();
            await this.makeRoom(0, true);
            await Deno.rename(temporary, this.path(hash));
            created = false;
            const entry = { size, pins: 1 };
            this.entries.set(hash, entry);
            job.entry = entry; // Hold until every waiting request acquires a pin.
            this.metrics.bytes += size;
            this.metrics.reserved -= this.options.maxFileSize;
            reserved = false;
          });
          // Source preferences are hints only; their persistence cannot affect bytes.
          await this.hint(request.good, source, controller.signal);
          return true;
        } catch (error) {
          if (job.verificationStarted !== undefined) {
            job.verificationMs += performance.now() - job.verificationStarted;
            job.verificationStarted = undefined;
          }
          this.metrics.failures++;
          if (error instanceof BlobIntegrityError) {
            this.metrics.corrupt++;
            await this.hint(request.bad, source, controller.signal);
          }
          console.warn(
            `[nsite:disk-cache] fill ${hash.slice(0, 12)} from ${
              parseBlossomURL(source)?.origin ?? "invalid-url"
            } failed: ${logValue(error)}`,
          );
          if (error instanceof CacheAdmissionError) {
            throw error;
          }
        } finally {
          clearTimeout(stalled);
          attempt.abort();
          await reader?.cancel().catch(() => {});
          try {
            file?.close();
            if (created) {
              await Deno.remove(temporary);
            }
          } catch (error) {
            // Keep the reservation charged and stop new fills until restart.
            this.broken = true;
            reserved = false;
            throw error;
          }
        }
      }
      return false;
    } finally {
      clearTimeout(timer);
      if (reserved) {
        await this.exclusive(() => {
          this.metrics.reserved -= this.options.maxFileSize;
          return Promise.resolve();
        });
      }
    }
  }

  /** True when verified bytes for the hash are already on local disk */
  has(hash: string): boolean {
    return this.entries.has(hash);
  }

  async response(
    hash: string,
    request: BlobRequest,
  ): Promise<Response | undefined> {
    const observation = request.observation;
    if (!isBlobHash(hash)) throw new Error("Invalid blob hash");
    if (this.closed || this.broken) this.reject("Disk cache unavailable");
    request.signal?.throwIfAborted();
    let entry = this.entries.get(hash);
    if (observation) observation.cache = entry ? "hit" : "miss";
    if (!entry) {
      if (this.metrics.waiters >= this.options.waiters) {
        this.reject("Fill waiters full");
      }
      const followers = this.hashWaiters.get(hash) ?? 0;
      if (followers >= this.options.perFillWaiters) {
        this.reject("Per-fill waiters full");
      }
      this.hashWaiters.set(hash, followers + 1);
      this.metrics.waiters++;
      this.metrics.misses++;
      const waitingSince = performance.now();
      let ownedFill = false;
      try {
        while (!entry) {
          request.signal?.throwIfAborted();
          // A retired fill may have promoted verified bytes before cancellation.
          entry = this.entries.get(hash);
          if (entry) {
            entry.pins++;
            break;
          }
          const existing = this.jobs.get(hash);
          const job = existing ?? this.newJob(hash, request);
          if (!existing) ownedFill = true;
          if (observation) {
            observation.cache = ownedFill ? "miss" : "coalesced";
            if (!ownedFill) observation.verification = "shared-fill";
            else if (observation.verification === "shared-fill") {
              observation.verification = "none";
            }
          }
          if (job.retiring) {
            await this.waitRetired(job, request.signal);
            continue;
          }
          try {
            entry = await this.wait(job, request.signal);
          } catch (error) {
            if (
              request.signal?.aborted || error instanceof CacheAdmissionError ||
              job.publisher === request.publisher
            ) throw error;
          } finally {
            // Only the creator attributes this job's hashing. Cancellation takes
            // a snapshot: other waiters may continue after the creator leaves.
            if (!existing && observation && job.verificationAttempted) {
              observation.verification = "incremental-sha256";
              observation.verification_ms += job.verificationMs +
                (job.verificationStarted === undefined
                  ? 0
                  : performance.now() - job.verificationStarted);
            }
          }
          if (!entry && job.publisher === request.publisher) return undefined;
          if (!entry) await this.waitRetired(job, request.signal);
          // A foreign publisher's failure never poisons this publisher's fill.
        }
      } finally {
        if (observation) {
          observation.cache_wait_ms = performance.now() - waitingSince;
        }
        this.metrics.waiters--;
        const remaining = this.hashWaiters.get(hash)! - 1;
        if (remaining) this.hashWaiters.set(hash, remaining);
        else this.hashWaiters.delete(hash);
      }
    } else {
      this.metrics.hits++;
      if (observation) observation.verification = "previously-verified";
      entry.pins++;
    }
    try {
      if (observation) observation.verified = true;
      return await this.serve(hash, entry, request);
    } finally {
      entry.pins--;
    }
  }

  private async serve(hash: string, entry: Entry, request: BlobRequest) {
    request.signal?.throwIfAborted();
    this.entries.delete(hash);
    this.entries.set(hash, entry); // bounded LRU
    const incoming = new Headers(request.headers);
    const headers = new Headers({ "Content-Type": "application/octet-stream" });
    const identityTag = `"${hash}"`;
    const codingTag = (coding: ContentCoding) =>
      `"${hash}-${CODING_SUFFIX[coding]}"`;

    // Compressed copies are separate representations of the verified blob,
    // each with its own strong ETag. Ranges always use the identity bytes.
    let coding: ContentCoding | undefined;
    if (request.encodable) {
      headers.set("Vary", "Accept-Encoding");
      if (!incoming.has("range")) {
        const accepted = acceptedCodings(incoming.get("accept-encoding"));
        coding = accepted.find((c) => (entry.encoded?.get(c) ?? 0) > 0);
        const preferred = accepted[0];
        if (preferred && !entry.encoded?.has(preferred)) {
          this.scheduleCompression(hash, entry, preferred);
        }
      }
    }
    const etag = coding ? codingTag(coding) : identityTag;
    const size = coding ? entry.encoded!.get(coding)! : entry.size;

    // A client may hold any stored representation; confirm the one it has.
    const validators = [etag, identityTag];
    for (const [stored, bytes] of entry.encoded ?? []) {
      if (bytes) validators.push(codingTag(stored));
    }
    const matched = validators.find((tag) =>
      hasMatchingIfNoneMatch(incoming, tag)
    );
    if (matched) {
      headers.set("ETag", matched);
      return new Response(null, { status: 304, headers });
    }
    headers.set("ETag", etag);
    if (coding) {
      headers.set("Content-Encoding", coding);
      this.metrics.encoded++;
    } else {
      headers.set("Accept-Ranges", "bytes");
    }

    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = incoming.get("range");
    const ifRange = incoming.get("if-range");
    if (
      !coding && request.method !== "HEAD" && range &&
      (!ifRange || ifRange === identityTag)
    ) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match && (match[1] || match[2])) {
        start = match[1]
          ? Number(match[1])
          : Math.max(0, entry.size - Number(match[2]));
        end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
        if (
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start > end || start >= entry.size
        ) {
          headers.set("Content-Range", `bytes */${entry.size}`);
          return new Response(null, { status: 416, headers });
        }
        status = 206;
        headers.set("Content-Range", `bytes ${start}-${end}/${entry.size}`);
      }
      // Unsupported/multipart ranges are ignored, as permitted by HTTP.
    }
    headers.set("Content-Length", String(Math.max(0, end - start + 1)));
    if (request.method === "HEAD") {
      return new Response(null, { status, headers });
    }
    await this.acquireReader(request.signal);
    entry.pins++;
    let file: Deno.FsFile | undefined;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let streamController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const close = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      file?.close();
      entry.pins--;
      this.metrics.readers--;
      this.readerQueue[0]?.grant();
      this.readClosers.delete(abort);
    };
    const abort = () => {
      if (!finished) {
        streamController?.error(new Error("Local read cancelled or stalled"));
      }
      close();
    };
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(abort, this.options.stallTimeout);
    };
    try {
      file = await Deno.open(
        coding ? this.variantPath(hash, coding) : this.path(hash),
        { read: true },
      );
      await file.seek(start, Deno.SeekMode.Start);
      if (this.closed) {
        throw new CacheAdmissionError("Disk cache shutting down");
      }
      request.signal?.throwIfAborted();
      let remaining = Math.max(0, end - start + 1);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
        async pull(controller) {
          try {
            const chunk = new Uint8Array(Math.min(64 * 1024, remaining));
            const count = remaining ? await file!.read(chunk) : null;
            if (finished) return;
            if (count === null && remaining) {
              throw new Error("Truncated local cache file");
            }
            if (count) {
              remaining -= count;
              controller.enqueue(chunk.subarray(0, count));
            }
            if (!remaining) {
              close();
              controller.close();
            } else reset();
          } catch (error) {
            if (!finished) {
              close();
              controller.error(error);
            }
          }
        },
        cancel: close,
      });
      request.signal?.addEventListener("abort", abort, { once: true });
      this.readClosers.add(abort);
      reset();
      return new Response(body, { status, headers });
    } catch (error) {
      close();
      throw error;
    }
  }

  /** Resolves once queued background compressions have finished. */
  async compressionSettled() {
    while (this.compressing) await this.compressing;
  }

  /** Queue a background compression; requests never wait for it. */
  private scheduleCompression(
    hash: string,
    entry: Entry,
    coding: ContentCoding,
  ) {
    const max = this.options.compressMaxSize ?? 0;
    const key = `${hash}.${coding}`;
    if (
      this.closed || this.broken || entry.size < MIN_COMPRESSIBLE_SIZE ||
      entry.size > max || this.compressionKeys.has(key) ||
      this.compressionQueue.length >= COMPRESSION_QUEUE
    ) return;
    this.compressionKeys.add(key);
    this.compressionQueue.push({ hash, entry, coding });
    this.pumpCompression();
  }

  /** One compression at a time keeps CPU for serving requests. */
  private pumpCompression() {
    if (this.compressing || this.closed || this.broken) return;
    const task = this.compressionQueue.shift();
    if (!task) return;
    this.compressing = this.compress(task.hash, task.entry, task.coding)
      .catch((error) => {
        if (this.closed) return;
        this.metrics.compressionFailures++;
        console.warn(
          `[nsite:disk-cache] compress ${
            task.hash.slice(0, 12)
          } as ${task.coding} failed: ${logValue(error)}`,
        );
      })
      .finally(() => {
        this.compressionKeys.delete(`${task.hash}.${task.coding}`);
        this.compressing = undefined;
        this.pumpCompression();
      });
  }

  private async compress(hash: string, entry: Entry, coding: ContentCoding) {
    // Evicted or already handled since it was queued.
    if (this.entries.get(hash) !== entry || entry.encoded?.has(coding)) return;
    entry.pins++; // The source file must outlive the worker's read.
    const temporary = `${this.directory}/${crypto.randomUUID()}.tmp`;
    let reserved = false;
    let created = false;
    try {
      // Reserve the worst case (the uncompressed size) before writing.
      await this.exclusive(async () => {
        if (this.broken || this.closed) {
          throw new Error("Disk cache unavailable");
        }
        await this.makeRoom(entry.size);
        this.metrics.reserved += entry.size;
        reserved = true;
      });
      created = true;
      const result = await this.runWorker({
        hash,
        input: this.path(hash),
        output: temporary,
        coding,
        limit: Math.floor(entry.size * COMPRESSION_KEEP_RATIO),
      });
      if ("error" in result) throw new Error(result.error);
      await this.exclusive(async () => {
        this.metrics.reserved -= entry.size;
        reserved = false;
        entry.encoded ??= new Map();
        if (!result.written) {
          entry.encoded.set(coding, 0);
          return;
        }
        if (this.closed || this.broken) return;
        await Deno.rename(temporary, this.variantPath(hash, coding));
        created = false;
        entry.encoded.set(coding, result.size);
        this.metrics.bytes += result.size;
        this.metrics.compressions++;
      });
    } catch (error) {
      // Do not retry a blob that fails to compress on every request; a full
      // or pinned cache is temporary, so that case may be retried later.
      if (!this.closed && !(error instanceof CacheAdmissionError)) {
        (entry.encoded ??= new Map()).set(coding, 0);
      }
      throw error;
    } finally {
      entry.pins--;
      if (reserved) {
        await this.exclusive(() => {
          this.metrics.reserved -= entry.size;
          return Promise.resolve();
        });
      }
      if (created) {
        try {
          await Deno.remove(temporary);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) this.broken = true;
        }
      }
    }
  }

  private runWorker(
    task: Omit<CompressionTask, "id">,
  ): Promise<CompressionResult> {
    if (!this.worker) {
      const worker = new Worker(
        new URL("./compression-worker.ts", import.meta.url).href,
        { type: "module" },
      );
      worker.onmessage = (event: MessageEvent<CompressionResult>) => {
        const pending = this.workerTasks.get(event.data.id);
        this.workerTasks.delete(event.data.id);
        pending?.resolve(event.data);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        this.stopWorker(
          new Error(event.message || "Compression worker failed"),
        );
      };
      this.worker = worker;
    }
    const id = ++this.nextTaskId;
    return new Promise((resolve, reject) => {
      this.workerTasks.set(id, { resolve, reject });
      this.worker!.postMessage({ ...task, id } satisfies CompressionTask);
    });
  }

  private stopWorker(reason: Error) {
    this.worker?.terminate();
    this.worker = undefined;
    for (const pending of this.workerTasks.values()) pending.reject(reason);
    this.workerTasks.clear();
  }

  private async acquireReader(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closed) this.reject("Disk cache shutting down");
    if (this.metrics.readers < this.options.readers) {
      this.metrics.readers++;
      return;
    }
    if (this.readerQueue.length >= this.options.waiters) {
      this.reject("Local reader queue full");
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.readerQueue.splice(this.readerQueue.indexOf(waiter), 1);
        this.metrics.readerWaiters--;
      };
      const abort = () => {
        cleanup();
        reject(
          signal?.reason ?? new CacheAdmissionError("Reader wait cancelled"),
        );
      };
      const waiter = {
        grant: () => {
          cleanup();
          this.metrics.readers++;
          resolve();
        },
        cancel: abort,
      };
      const timer = setTimeout(() => {
        cleanup();
        this.metrics.rejected++;
        reject(new CacheAdmissionError("Reader queue deadline"));
      }, this.options.queueTimeout);
      this.readerQueue.push(waiter);
      this.metrics.readerWaiters++;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of [...this.readerQueue]) waiter.cancel();
    for (const job of [...this.queue]) {
      this.dequeue(job);
      this.jobs.delete(job.hash);
      job.retiring = true;
      job.resolve(false);
      job.retire();
    }
    this.metrics.pending = 0;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) {
      job.retiring = true;
      job.controller.abort();
    }
    await Promise.all(jobs.map((job) => job.retired));
    this.compressionQueue.length = 0;
    this.stopWorker(new Error("Disk cache shutting down"));
    await this.compressing;
    await this.mutation;
    for (const close of this.readClosers) close();
    this.lock.close();
  }
}
