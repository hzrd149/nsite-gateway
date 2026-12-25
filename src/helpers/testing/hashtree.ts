// Test fixtures: a minimal Hashtree writer for unit and integration tests.

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Minimal canonical MessagePack encoder for test fixtures matching hashtree-spec.
function encodeUint(value: number): Uint8Array {
  if (value < 128) return new Uint8Array([value]);
  if (value < 256) return new Uint8Array([0xcc, value]);
  if (value < 65536) return new Uint8Array([0xcd, value >> 8, value & 0xff]);
  return new Uint8Array([
    0xce,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function encodeStr(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length < 32) return new Uint8Array([0xa0 + bytes.length, ...bytes]);
  return new Uint8Array([0xd9, bytes.length, ...bytes]);
}

function encodeBin(bytes: Uint8Array): Uint8Array {
  return new Uint8Array([0xc4, bytes.length, ...bytes]);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeMap(entries: [string, Uint8Array][]): Uint8Array {
  return concat([
    new Uint8Array([0x80 + entries.length]),
    ...entries.flatMap(([k, v]) => [encodeStr(k), v]),
  ]);
}

function encodeArray(items: Uint8Array[]): Uint8Array {
  return concat([new Uint8Array([0x90 + items.length]), ...items]);
}

export function encodeManifest(node: {
  t: 1 | 2 | 3;
  l: Array<{
    h: string;
    k?: string;
    m?: Record<string, string | number>;
    n?: string;
    s: number;
    t: 0 | 1 | 2 | 3;
  }>;
}): Uint8Array {
  const links = node.l.map((link) => {
    const fields: [string, Uint8Array][] = [[
      "h",
      encodeBin(hexToBytes(link.h)),
    ]];
    if (link.k) fields.push(["k", encodeBin(hexToBytes(link.k))]);
    if (link.m) {
      const metaEntries = Object.keys(link.m)
        .sort()
        .map((k): [string, Uint8Array] => {
          const val = link.m![k];
          return [
            k,
            typeof val === "string" ? encodeStr(val) : encodeUint(val),
          ];
        });
      fields.push(["m", encodeMap(metaEntries)]);
    }
    if (link.n !== undefined) fields.push(["n", encodeStr(link.n)]);
    fields.push(["s", encodeUint(link.s)]);
    fields.push(["t", encodeUint(link.t)]);
    return encodeMap(fields);
  });
  return encodeMap([
    ["l", encodeArray(links)],
    ["t", encodeUint(node.t)],
  ]);
}

async function encryptAesGcm(
  rawKey: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    rawKey as BufferSource,
    "AES-GCM",
    false,
    ["encrypt"],
  );
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource },
      key,
      plaintext as BufferSource,
    ),
  );
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  const writeDone = writer.write(bytes as BufferSource).then(() =>
    writer.close()
  );
  const chunks: Uint8Array[] = [];
  const reader = cs.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await writeDone;
  return concat(chunks);
}

export type StoredObject = { h: string; k?: string };
export type Suite = "plain" | "chk" | "rnd" | "chk-deflate" | "rnd-deflate";

/** Stores objects by hash the way a Blossom server would */
export class HashtreeFixture {
  readonly blobs = new Map<string, Uint8Array>();

  async put(bytes: Uint8Array, suite: Suite = "plain"): Promise<StoredObject> {
    let stored = bytes;
    let k: string | undefined;
    if (suite === "chk" || suite === "chk-deflate") {
      const payload = suite === "chk-deflate" ? await deflateRaw(bytes) : bytes;
      const chkKey = await sha256Hex(payload);
      const material = await crypto.subtle.importKey(
        "raw",
        hexToBytes(chkKey) as BufferSource,
        "HKDF",
        false,
        ["deriveBits"],
      );
      const aesKey = await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new TextEncoder().encode("hashtree-chk"),
          info: new TextEncoder().encode("encryption-key"),
        },
        material,
        256,
      );
      stored = await encryptAesGcm(
        new Uint8Array(aesKey),
        new Uint8Array(12),
        payload,
      );
      k = `${suite === "chk-deflate" ? "03" : "01"}${chkKey}`;
    } else if (suite === "rnd" || suite === "rnd-deflate") {
      const payload = suite === "rnd-deflate" ? await deflateRaw(bytes) : bytes;
      const rawKey = crypto.getRandomValues(new Uint8Array(32));
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      stored = concat([nonce, await encryptAesGcm(rawKey, nonce, payload)]);
      k = `${suite === "rnd-deflate" ? "04" : "02"}${
        Array.from(rawKey, (b) => b.toString(16).padStart(2, "0")).join("")
      }`;
    }
    const h = await sha256Hex(stored);
    this.blobs.set(h, stored);
    return k ? { h, k } : { h };
  }

  readonly fetch = (hash: string) => Promise.resolve(this.blobs.get(hash));
}
