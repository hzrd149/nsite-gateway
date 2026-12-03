/**
 * Compresses verified blobs off the main thread: node:zlib Brotli and gzip run
 * synchronously and would otherwise stall every request for seconds.
 */
import { createHash } from "node:crypto";
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import type { ContentCoding } from "../helpers/content-coding.ts";

export interface CompressionTask {
  id: number;
  hash: string;
  input: string;
  output: string;
  coding: ContentCoding;
  /** Output is written only when strictly smaller than this many bytes. */
  limit: number;
}

export type CompressionResult =
  | { id: number; size: number; written: boolean }
  | { id: number; error: string };

/** Highest Brotli quality is slow (under 1 MB/s), so large blobs use 9. */
const MAX_QUALITY_SIZE = 4 * 1024 * 1024;

function compress(task: CompressionTask): CompressionResult {
  const data = Deno.readFileSync(task.input);
  const encoded = task.coding === "br"
    ? brotliCompressSync(data, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: data.byteLength <= MAX_QUALITY_SIZE
          ? 11
          : 9,
        [constants.BROTLI_PARAM_SIZE_HINT]: data.byteLength,
      },
    })
    : gzipSync(data, { level: 9 });
  if (encoded.byteLength >= task.limit) {
    return { id: task.id, size: encoded.byteLength, written: false };
  }
  // Only bytes that decode back to the signed hash may ever be served.
  const decoded = task.coding === "br"
    ? brotliDecompressSync(encoded)
    : gunzipSync(encoded);
  if (createHash("sha256").update(decoded).digest("hex") !== task.hash) {
    throw new Error("Encoded blob does not decode to its hash");
  }
  const file = Deno.openSync(task.output, {
    createNew: true,
    write: true,
    mode: 0o600,
  });
  try {
    let offset = 0;
    while (offset < encoded.byteLength) {
      offset += file.writeSync(encoded.subarray(offset));
    }
    file.syncSync();
  } finally {
    file.close();
  }
  return { id: task.id, size: encoded.byteLength, written: true };
}

/** The worker global, typed locally: JSR bans `/// <reference lib>` directives. */
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<CompressionTask>) => void) | null;
  postMessage(message: CompressionResult): void;
};

scope.onmessage = (event) => {
  const task = event.data;
  let result: CompressionResult;
  try {
    result = compress(task);
  } catch (error) {
    result = {
      id: task.id,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  scope.postMessage(result);
};
