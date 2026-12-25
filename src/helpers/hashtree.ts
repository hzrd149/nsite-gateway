import { extname, join } from "@std/path/posix";
import { isBlobHash } from "./blossom.ts";

export const HASHTREE_LINK_BLOB = 0;
export const HASHTREE_LINK_FILE = 1;
export const HASHTREE_LINK_DIR = 2;
export const HASHTREE_LINK_FANOUT = 3;

export const MAX_HASHTREE_DEPTH = 32;
export const MAX_HASHTREE_MANIFEST_BYTES = 1024 * 1024;
export const MAX_HASHTREE_MANIFESTS = 256;
export const MAX_HASHTREE_CHUNKS = 4096;
/**
 * Largest encrypted file or chunk served. AES-GCM needs the whole ciphertext
 * in memory; hashtree-spec writers split files into 2 MiB chunks.
 */
export const MAX_HASHTREE_ENCRYPTED_BYTES = 8 * 1024 * 1024;

const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
/** Largest size difference between an object and its ciphertext (`rnd-v1`) */
const MAX_ENCRYPTION_OVERHEAD = GCM_NONCE_BYTES + GCM_TAG_BYTES;

export type HashtreeLinkType = 0 | 1 | 2 | 3;
export type HashtreeNodeType = 1 | 2 | 3;

export type HashtreeMetadata = Record<string, unknown>;

/** A stored object: the hash of its stored bytes, and its key when encrypted */
export type HashtreeRef = {
  sha256: string;
  /** Suite-prefixed key as 66 lowercase hex characters */
  key?: string;
};

export type HashtreeLink = {
  h: string;
  k?: string;
  m?: HashtreeMetadata;
  n?: string;
  s: number;
  t: HashtreeLinkType;
};

export type HashtreeManifest = {
  l: HashtreeLink[];
  t: HashtreeNodeType;
};

export type HashtreePathMatch = HashtreeRef & {
  path: string;
  linkType: 0 | 1;
  size: number;
  is404: boolean;
};

export type HashtreePathResolution =
  | { status: "found"; match: HashtreePathMatch }
  | { status: "not-found" }
  | { status: "unavailable" }
  | { status: "invalid"; reason: string };

export type HashtreeFileChunk = HashtreeRef & {
  /** Plaintext size */
  size: number;
};

export type HashtreeChunkPlan =
  | { status: "ok"; chunks: HashtreeFileChunk[]; totalSize: number }
  | { status: "unavailable" }
  | { status: "invalid"; reason: string };

export type FetchVerifiedBlobBytes = (
  sha256: string,
  maxBytes: number,
) => Promise<Uint8Array | undefined>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();
const HEX = Array.from(
  { length: 256 },
  (_, i) => i.toString(16).padStart(2, "0"),
);

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]];
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** True for a `chk-v1`, `rnd-v1`, `chk-deflate-v1`, or `rnd-deflate-v1` key encoded as lowercase hex */
export function isHashtreeKey(value: unknown): value is string {
  return typeof value === "string" && /^0[1-4][0-9a-f]{64}$/.test(value);
}

/** True for a key that may encrypt a manifest node (`chk-v1` or `rnd-v1`) */
export function isManifestHashtreeKey(value: unknown): value is string {
  return typeof value === "string" && /^0[12][0-9a-f]{64}$/.test(value);
}

/** True for a compressed leaf key (`chk-deflate-v1` or `rnd-deflate-v1`) */
export function isCompressedHashtreeKey(value: unknown): value is string {
  return typeof value === "string" && /^0[34][0-9a-f]{64}$/.test(value);
}

async function inflateRawBounded(
  compressed: Uint8Array<ArrayBuffer>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writeDone = writer.write(compressed)
    .then(() => writer.close())
    .catch((error) => error);
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Decompressed object exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const writeError = await writeDone;
  if (writeError instanceof Error) throw writeError;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function decryptAesGcm(
  rawKey: Uint8Array<ArrayBuffer>,
  nonce: Uint8Array<ArrayBuffer>,
  ciphertext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, [
    "decrypt",
  ]);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      ciphertext,
    ),
  );
}

/**
 * Decrypts a stored object whose SHA-256 was already verified, per
 * https://github.com/mmalmi/hashtree-spec/blob/main/specs/chk-encryption.md.
 * Throws when the key does not match the object or decompression exceeds bounds.
 */
export async function decryptHashtreeBlob(
  stored: Uint8Array,
  key: string,
  options: { maxSize?: number; expectedSize?: number } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isHashtreeKey(key)) throw new Error("Invalid Hashtree key");
  const bytes = stored as Uint8Array<ArrayBuffer>;
  const suite = key.slice(0, 2);
  const rawKey = hexToBytes(key.slice(2));
  const isRandom = suite === "02" || suite === "04";
  const isCompressed = suite === "03" || suite === "04";

  let inner: Uint8Array<ArrayBuffer>;
  if (isRandom) {
    if (bytes.length < MAX_ENCRYPTION_OVERHEAD) {
      throw new Error("Encrypted object is too short");
    }
    inner = await decryptAesGcm(
      rawKey,
      bytes.subarray(0, GCM_NONCE_BYTES),
      bytes.subarray(GCM_NONCE_BYTES),
    );
  } else {
    const material = await crypto.subtle.importKey(
      "raw",
      rawKey,
      "HKDF",
      false,
      [
        "deriveBits",
      ],
    );
    const aesKey = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: utf8Encoder.encode("hashtree-chk"),
        info: utf8Encoder.encode("encryption-key"),
      },
      material,
      256,
    );
    inner = await decryptAesGcm(
      new Uint8Array(aesKey),
      new Uint8Array(GCM_NONCE_BYTES),
      bytes,
    );
    const digest = await crypto.subtle.digest("SHA-256", inner);
    if (bytesToHex(new Uint8Array(digest)) !== key.slice(2)) {
      throw new Error("Decrypted object does not match its key");
    }
  }

  if (!isCompressed) {
    if (
      options.expectedSize !== undefined &&
      inner.length !== options.expectedSize
    ) {
      throw new Error("Decrypted object size mismatch");
    }
    return inner;
  }

  const cap = Math.min(
    options.maxSize ?? MAX_HASHTREE_ENCRYPTED_BYTES,
    MAX_HASHTREE_ENCRYPTED_BYTES,
  );
  if (options.expectedSize !== undefined && options.expectedSize > cap) {
    throw new Error("Declared decompressed object exceeds size limit");
  }
  const limit = options.expectedSize !== undefined
    ? Math.min(options.expectedSize, cap)
    : cap;
  const plaintext = await inflateRawBounded(inner, limit);
  if (
    options.expectedSize !== undefined &&
    plaintext.length !== options.expectedSize
  ) {
    throw new Error("Decompressed object size mismatch");
  }
  return plaintext;
}

export function compareUtf8(a: string, b: string): number {
  const ab = utf8Encoder.encode(a);
  const bb = utf8Encoder.encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ab[i] !== bb[i]) return ab[i] - bb[i];
  }
  return ab.length - bb.length;
}

class MsgPackReader {
  readonly #bytes: Uint8Array;
  readonly #view: DataView;
  offset = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  #readByte(): number {
    if (this.offset >= this.#bytes.length) {
      throw new Error("Unexpected end of MessagePack");
    }
    return this.#bytes[this.offset++];
  }

  #readSlice(length: number): Uint8Array {
    if (this.offset + length > this.#bytes.length) {
      throw new Error("Unexpected end of MessagePack");
    }
    const slice = this.#bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  #readUint16(): number {
    if (this.offset + 2 > this.#bytes.length) {
      throw new Error("Unexpected end of MessagePack");
    }
    const v = this.#view.getUint16(this.offset);
    this.offset += 2;
    return v;
  }

  #readUint32(): number {
    if (this.offset + 4 > this.#bytes.length) {
      throw new Error("Unexpected end of MessagePack");
    }
    const v = this.#view.getUint32(this.offset);
    this.offset += 4;
    return v;
  }

  readValue(depth = 0): unknown {
    if (depth > 32) throw new Error("MessagePack nesting too deep");
    const b = this.#readByte();
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 256;
    if ((b & 0xf0) === 0x80) return this.#readMap(b & 0x0f, depth + 1);
    if ((b & 0xf0) === 0x90) return this.#readArray(b & 0x0f, depth + 1);
    if ((b & 0xe0) === 0xa0) return this.#readString(b & 0x1f);

    switch (b) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return this.#readSlice(this.#readByte());
      case 0xc5:
        return this.#readSlice(this.#readUint16());
      case 0xc6:
        return this.#readSlice(this.#readUint32());
      case 0xca: {
        if (this.offset + 4 > this.#bytes.length) {
          throw new Error("Unexpected end of MessagePack");
        }
        const v = this.#view.getFloat32(this.offset);
        this.offset += 4;
        if (!Number.isFinite(v)) throw new Error("Non-finite float");
        return v;
      }
      case 0xcb: {
        if (this.offset + 8 > this.#bytes.length) {
          throw new Error("Unexpected end of MessagePack");
        }
        const v = this.#view.getFloat64(this.offset);
        this.offset += 8;
        if (!Number.isFinite(v)) throw new Error("Non-finite float");
        return v;
      }
      case 0xcc:
        return this.#readByte();
      case 0xcd:
        return this.#readUint16();
      case 0xce:
        return this.#readUint32();
      case 0xcf: {
        if (this.offset + 8 > this.#bytes.length) {
          throw new Error("Unexpected end of MessagePack");
        }
        const v = this.#view.getBigUint64(this.offset);
        this.offset += 8;
        return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
      }
      case 0xd0: {
        const v = this.#readByte();
        return v >= 128 ? v - 256 : v;
      }
      case 0xd1: {
        if (this.offset + 2 > this.#bytes.length) {
          throw new Error("Unexpected end of MessagePack");
        }
        const v = this.#view.getInt16(this.offset);
        this.offset += 2;
        return v;
      }
      case 0xd2: {
        if (this.offset + 4 > this.#bytes.length) {
          throw new Error("Unexpected end of MessagePack");
        }
        const v = this.#view.getInt32(this.offset);
        this.offset += 4;
        return v;
      }
      case 0xd3: {
        if (this.offset + 8 > this.#bytes.length) {
          throw new Error("Unexpected end of MessagePack");
        }
        const v = this.#view.getBigInt64(this.offset);
        this.offset += 8;
        return v >= BigInt(Number.MIN_SAFE_INTEGER) &&
            v <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(v)
          : v;
      }
      case 0xd9:
        return this.#readString(this.#readByte());
      case 0xda:
        return this.#readString(this.#readUint16());
      case 0xdb:
        return this.#readString(this.#readUint32());
      case 0xdc:
        return this.#readArray(this.#readUint16(), depth + 1);
      case 0xdd:
        return this.#readArray(this.#readUint32(), depth + 1);
      case 0xde:
        return this.#readMap(this.#readUint16(), depth + 1);
      case 0xdf:
        return this.#readMap(this.#readUint32(), depth + 1);
      default:
        throw new Error(`Unsupported MessagePack type 0x${b.toString(16)}`);
    }
  }

  #readString(length: number): string {
    return utf8Decoder.decode(this.#readSlice(length));
  }

  #readArray(length: number, depth: number): unknown[] {
    const out = new Array<unknown>(length);
    for (let i = 0; i < length; i++) out[i] = this.readValue(depth);
    return out;
  }

  #readMap(length: number, depth: number): Map<string, unknown> {
    const map = new Map<string, unknown>();
    for (let i = 0; i < length; i++) {
      const key = this.readValue(depth);
      if (typeof key !== "string") {
        throw new Error("MessagePack map key must be a UTF-8 string");
      }
      if (map.has(key)) throw new Error(`Duplicate map key: ${key}`);
      map.set(key, this.readValue(depth));
    }
    return map;
  }
}

function validateMetadata(value: unknown): unknown {
  if (
    value === null || typeof value === "boolean" || typeof value === "string" ||
    typeof value === "bigint"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite metadata number");
    return value;
  }
  if (Array.isArray(value)) return value.map(validateMetadata);
  if (value instanceof Map) {
    const out: HashtreeMetadata = Object.create(null);
    for (const [k, v] of value.entries()) out[k] = validateMetadata(v);
    return out;
  }
  throw new Error("Unsupported metadata value type");
}

function validateEntryName(name: unknown): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Directory entry name must be a non-empty string");
  }
  if (
    name === "." || name === ".." || name.includes("/") || name.includes("\0")
  ) {
    throw new Error(`Invalid directory entry name: ${JSON.stringify(name)}`);
  }
  return name;
}

function asSafeUnsignedSize(value: unknown): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid link size");
    }
    return value;
  }
  throw new Error("Link size must be an unsigned safe integer");
}

function asPositiveInt(value: unknown, label: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (
    typeof value === "bigint" && value > 0n &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(value);
  }
  throw new Error(`${label} must be a positive integer`);
}

function decodeLinkKey(value: unknown): string {
  if (value instanceof Uint8Array) {
    const hex = bytesToHex(value);
    // Legacy trees store the bare 32-byte CHK key
    const key = value.length === 32 ? `01${hex}` : hex;
    if (isHashtreeKey(key)) return key;
  }
  throw new Error("Link key must use a known encryption suite");
}

/**
 * Decodes and validates a decrypted Hashtree manifest (`t = 1`, `2`, or `3`)
 * per https://github.com/mmalmi/hashtree-spec.
 */
export function decodeHashtreeManifest(bytes: Uint8Array): HashtreeManifest {
  if (bytes.length > MAX_HASHTREE_MANIFEST_BYTES) {
    throw new Error("Hashtree manifest exceeds size limit");
  }
  const reader = new MsgPackReader(bytes);
  const root = reader.readValue();
  if (reader.offset !== bytes.length) {
    throw new Error("Trailing bytes after Hashtree manifest");
  }
  if (!(root instanceof Map)) {
    throw new Error("Hashtree manifest root must be a map");
  }

  for (const key of root.keys()) {
    if (key !== "l" && key !== "t") {
      throw new Error(`Unknown manifest root field: ${key}`);
    }
  }

  const nodeType = root.get("t");
  if (
    nodeType !== HASHTREE_LINK_FILE &&
    nodeType !== HASHTREE_LINK_DIR &&
    nodeType !== HASHTREE_LINK_FANOUT
  ) {
    throw new Error(`Unsupported manifest node type: ${String(nodeType)}`);
  }

  const rawLinks = root.get("l");
  if (!Array.isArray(rawLinks)) {
    throw new Error("Manifest links field must be an array");
  }

  const seenNames = new Set<string>();
  let prevLast: string | undefined;
  const links: HashtreeLink[] = rawLinks.map((entry) => {
    if (!(entry instanceof Map)) throw new Error("Manifest link must be a map");
    for (const key of entry.keys()) {
      if (!["h", "k", "m", "n", "s", "t"].includes(key)) {
        throw new Error(`Unknown link field: ${key}`);
      }
    }

    const rawHash = entry.get("h");
    if (!(rawHash instanceof Uint8Array) || rawHash.length !== 32) {
      throw new Error("Link hash must be 32-byte binary");
    }
    const rawType = entry.get("t");
    if (
      rawType !== HASHTREE_LINK_BLOB &&
      rawType !== HASHTREE_LINK_FILE &&
      rawType !== HASHTREE_LINK_DIR &&
      rawType !== HASHTREE_LINK_FANOUT
    ) {
      throw new Error(`Unsupported link type: ${String(rawType)}`);
    }

    const link: HashtreeLink = {
      h: bytesToHex(rawHash),
      s: asSafeUnsignedSize(entry.get("s")),
      t: rawType,
    };

    if (entry.has("k")) {
      link.k = decodeLinkKey(entry.get("k"));
      if (isCompressedHashtreeKey(link.k) && link.t !== HASHTREE_LINK_BLOB) {
        throw new Error(
          "Compressed encryption suites may only be used on leaf blobs",
        );
      }
    }

    if (entry.has("m")) {
      const rawMeta = entry.get("m");
      if (!(rawMeta instanceof Map)) {
        throw new Error("Link metadata must be a map");
      }
      link.m = validateMetadata(rawMeta) as HashtreeMetadata;
    }

    if (entry.has("n")) {
      if (nodeType !== HASHTREE_LINK_DIR) {
        throw new Error("Only directory manifests may contain named links");
      }
      const name = validateEntryName(entry.get("n"));
      if (seenNames.has(name)) {
        throw new Error(`Duplicate directory entry name: ${name}`);
      }
      seenNames.add(name);
      link.n = name;
    } else if (nodeType === HASHTREE_LINK_DIR) {
      throw new Error("Directory manifest links must include entry name");
    }

    if (
      nodeType === HASHTREE_LINK_FILE &&
      link.t !== HASHTREE_LINK_BLOB &&
      link.t !== HASHTREE_LINK_FILE
    ) {
      throw new Error(`Invalid file manifest child type: ${link.t}`);
    }

    if (nodeType === HASHTREE_LINK_FANOUT) {
      if (link.t !== HASHTREE_LINK_DIR && link.t !== HASHTREE_LINK_FANOUT) {
        throw new Error(`Invalid directory fanout child type: ${link.t}`);
      }
      if (!link.m) {
        throw new Error("Directory fanout links must include metadata");
      }
      asPositiveInt(link.m.count, "Fanout count");
      const first = validateEntryName(link.m.first);
      const last = validateEntryName(link.m.last);
      if (compareUtf8(first, last) > 0) {
        throw new Error("Fanout first bound exceeds last bound");
      }
      if (prevLast !== undefined && compareUtf8(prevLast, first) >= 0) {
        throw new Error("Fanout bounds must be strictly ascending");
      }
      prevLast = last;
    }

    return link;
  });

  return { l: links, t: nodeType };
}

class TraversalInvalidError extends Error {}
class TraversalUnavailableError extends Error {}

function linkRef(link: HashtreeLink): HashtreeRef {
  return link.k ? { sha256: link.h, key: link.k } : { sha256: link.h };
}

/** Fetches, decrypts and decodes one manifest, or throws a traversal error */
async function loadManifest(
  ref: HashtreeRef,
  fetchVerifiedBlobBytes: FetchVerifiedBlobBytes,
  maxBytes: number,
): Promise<HashtreeManifest> {
  if (ref.key && !isManifestHashtreeKey(ref.key)) {
    throw new TraversalInvalidError(
      "Manifest nodes must not use compressed encryption",
    );
  }
  const stored = await fetchVerifiedBlobBytes(
    ref.sha256,
    maxBytes + (ref.key ? MAX_ENCRYPTION_OVERHEAD : 0),
  );
  if (!stored) throw new TraversalUnavailableError();
  try {
    return decodeHashtreeManifest(
      ref.key ? await decryptHashtreeBlob(stored, ref.key) : stored,
    );
  } catch (error) {
    throw new TraversalInvalidError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Splits a URL path first, then percent-decodes each segment on its own */
function decodePathSegments(path: string): string[] | undefined {
  try {
    return path.split("/").filter((s) => s.length > 0).map(decodeURIComponent);
  } catch {
    return undefined;
  }
}

/**
 * Resolves an HTTP request path against a Hashtree directory root, applying
 * NIP-5A's `index.html` and `/404.html` fallback rules.
 */
export async function resolveHashtreePath(
  root: HashtreeRef,
  requestPath: string,
  fetchVerifiedBlobBytes: FetchVerifiedBlobBytes,
  options: {
    maxDepth?: number;
    maxManifestBytes?: number;
    maxManifests?: number;
  } = {},
): Promise<HashtreePathResolution> {
  if (!isBlobHash(root.sha256)) {
    return { status: "invalid", reason: "Invalid Hashtree root hash" };
  }

  const maxDepth = options.maxDepth ?? MAX_HASHTREE_DEPTH;
  const maxManifestBytes = options.maxManifestBytes ??
    MAX_HASHTREE_MANIFEST_BYTES;
  const maxManifests = options.maxManifests ?? MAX_HASHTREE_MANIFESTS;
  const decodedCache = new Map<string, HashtreeManifest>();
  let manifestsLoaded = 0;

  async function loadDirNode(ref: HashtreeRef): Promise<HashtreeManifest> {
    const cacheKey = `${ref.sha256}:${ref.key ?? ""}`;
    const cached = decodedCache.get(cacheKey);
    if (cached) return cached;
    if (++manifestsLoaded > maxManifests) {
      throw new TraversalInvalidError(
        "Hashtree manifest traversal limit exceeded",
      );
    }
    const node = await loadManifest(
      ref,
      fetchVerifiedBlobBytes,
      maxManifestBytes,
    );
    if (node.t !== HASHTREE_LINK_DIR && node.t !== HASHTREE_LINK_FANOUT) {
      throw new TraversalInvalidError(
        `Expected directory manifest, got type ${node.t}`,
      );
    }
    decodedCache.set(cacheKey, node);
    return node;
  }

  async function lookupInDir(
    ref: HashtreeRef,
    segment: string,
    depth: number,
  ): Promise<HashtreeLink | undefined> {
    if (depth > maxDepth) {
      throw new TraversalInvalidError("Hashtree directory depth exceeded");
    }
    const node = await loadDirNode(ref);
    if (node.t === HASHTREE_LINK_DIR) {
      return node.l.find((link) => link.n === segment);
    }
    for (const child of node.l) {
      const first = child.m!.first as string;
      const last = child.m!.last as string;
      if (compareUtf8(segment, first) >= 0 && compareUtf8(segment, last) <= 0) {
        return await lookupInDir(linkRef(child), segment, depth + 1);
      }
    }
    return undefined;
  }

  async function resolveExactFile(
    segments: string[],
  ): Promise<HashtreeLink | undefined> {
    let current = root;
    let currentLink: HashtreeLink | undefined;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (
        segment === "." || segment === ".." || segment.includes("\0")
      ) {
        return undefined;
      }
      currentLink = await lookupInDir(current, segment, i);
      if (!currentLink) return undefined;
      if (i < segments.length - 1) {
        if (
          currentLink.t !== HASHTREE_LINK_DIR &&
          currentLink.t !== HASHTREE_LINK_FANOUT
        ) {
          return undefined;
        }
        current = linkRef(currentLink);
      }
    }
    if (
      !currentLink ||
      (currentLink.t !== HASHTREE_LINK_BLOB &&
        currentLink.t !== HASHTREE_LINK_FILE)
    ) {
      return undefined;
    }
    return currentLink;
  }

  const found = (
    segments: string[],
    link: HashtreeLink,
    is404: boolean,
  ): HashtreePathResolution => ({
    status: "found",
    match: {
      ...linkRef(link),
      path: `/${segments.join("/")}`,
      linkType: link.t as 0 | 1,
      size: link.s,
      is404,
    },
  });

  try {
    // Always verify the root directory manifest is reachable and valid first.
    await loadDirNode(root);
    const normalized = join("/", requestPath);
    const segments = decodePathSegments(normalized);
    if (segments) {
      const isDirectoryPath = normalized.endsWith("/");
      const candidates: string[][] = [];
      if (!isDirectoryPath) candidates.push(segments);
      if (isDirectoryPath || extname(normalized) === "") {
        candidates.push([...segments, "index.html"]);
      }
      for (const candidate of candidates) {
        const link = await resolveExactFile(candidate);
        if (link) return found(candidate, link, false);
      }
    }

    const notFound = await resolveExactFile(["404.html"]);
    if (notFound) return found(["404.html"], notFound, true);

    return { status: "not-found" };
  } catch (error) {
    if (error instanceof TraversalUnavailableError) {
      return { status: "unavailable" };
    }
    if (error instanceof TraversalInvalidError) {
      return { status: "invalid", reason: error.message };
    }
    throw error;
  }
}

/**
 * Recursively flattens a `t = 1` Hashtree file manifest into ordered leaf
 * chunks and verifies total plaintext byte length.
 */
export async function collectHashtreeFileChunks(
  file: HashtreeRef,
  fetchVerifiedBlobBytes: FetchVerifiedBlobBytes,
  options: {
    maxDepth?: number;
    maxManifestBytes?: number;
    maxManifests?: number;
    maxChunks?: number;
  } = {},
): Promise<HashtreeChunkPlan> {
  if (!isBlobHash(file.sha256)) {
    return { status: "invalid", reason: "Invalid file manifest hash" };
  }
  const maxDepth = options.maxDepth ?? MAX_HASHTREE_DEPTH;
  const maxManifestBytes = options.maxManifestBytes ??
    MAX_HASHTREE_MANIFEST_BYTES;
  const maxManifests = options.maxManifests ?? MAX_HASHTREE_MANIFESTS;
  const maxChunks = options.maxChunks ?? MAX_HASHTREE_CHUNKS;

  const chunks: HashtreeFileChunk[] = [];
  let manifestsLoaded = 0;
  let totalSize = 0;

  async function walk(ref: HashtreeRef, depth: number): Promise<void> {
    if (depth > maxDepth) {
      throw new TraversalInvalidError("Hashtree file manifest depth exceeded");
    }
    if (++manifestsLoaded > maxManifests) {
      throw new TraversalInvalidError(
        "Hashtree manifest traversal limit exceeded",
      );
    }
    const node = await loadManifest(
      ref,
      fetchVerifiedBlobBytes,
      maxManifestBytes,
    );
    if (node.t !== HASHTREE_LINK_FILE) {
      throw new TraversalInvalidError(
        `Expected file manifest, got type ${node.t}`,
      );
    }
    for (const child of node.l) {
      if (child.t === HASHTREE_LINK_BLOB) {
        if (chunks.length >= maxChunks) {
          throw new TraversalInvalidError("Hashtree file chunk limit exceeded");
        }
        chunks.push({ ...linkRef(child), size: child.s });
        totalSize += child.s;
      } else if (child.t === HASHTREE_LINK_FILE) {
        await walk(linkRef(child), depth + 1);
      }
    }
  }

  try {
    await walk(file, 0);
    return { status: "ok", chunks, totalSize };
  } catch (error) {
    if (error instanceof TraversalUnavailableError) {
      return { status: "unavailable" };
    }
    if (error instanceof TraversalInvalidError) {
      return { status: "invalid", reason: error.message };
    }
    throw error;
  }
}

export type ByteRange = {
  start: number;
  end: number;
};

/**
 * Parses a single HTTP `bytes=` range header against a known total length.
 * Returns `"none"` when absent or unsupported (e.g. multipart ranges),
 * `"unsatisfiable"` when syntactically valid but out of bounds, or a concrete
 * inclusive `{ start, end }` range.
 */
export function parseSingleByteRange(
  rangeHeader: string | null,
  totalSize: number,
): ByteRange | "none" | "unsatisfiable" {
  if (!rangeHeader) return "none";
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return "none";
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return "none";
  if (totalSize === 0) return "unsatisfiable";

  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "unsatisfiable";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd === ""
    ? totalSize - 1
    : Math.min(Number(rawEnd), totalSize - 1);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start >= totalSize ||
    start > end
  ) {
    return "unsatisfiable";
  }
  return { start, end };
}

export type ChunkSlice = HashtreeRef & {
  chunkSize: number;
  sliceStart: number;
  sliceEnd: number;
};

/** Selects the subset of chunks overlapping an inclusive byte range `[start, end]`. */
export function selectChunkSlices(
  chunks: readonly HashtreeFileChunk[],
  start: number,
  end: number,
): ChunkSlice[] {
  const slices: ChunkSlice[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const chunkEnd = offset + chunk.size - 1;
    if (chunk.size > 0 && chunkEnd >= start && offset <= end) {
      slices.push({
        sha256: chunk.sha256,
        ...(chunk.key ? { key: chunk.key } : {}),
        chunkSize: chunk.size,
        sliceStart: Math.max(0, start - offset),
        sliceEnd: Math.min(chunk.size - 1, end - offset),
      });
    }
    offset += chunk.size;
    if (offset > end) break;
  }
  return slices;
}
