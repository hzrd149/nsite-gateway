import { assertEquals, assertThrows } from "jsr:@std/assert";
import {
  collectHashtreeFileChunks,
  decodeHashtreeManifest,
  HASHTREE_LINK_BLOB,
  HASHTREE_LINK_DIR,
  HASHTREE_LINK_FANOUT,
  HASHTREE_LINK_FILE,
  parseSingleByteRange,
  resolveHashtreePath,
  selectChunkSlices,
} from "../hashtree.ts";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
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

function concat(parts: Uint8Array[]): Uint8Array {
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

function encodeManifest(node: {
  t: 1 | 2 | 3;
  l: Array<{
    h: string;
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

Deno.test("decodeHashtreeManifest matches published hashtree-spec vectors", async () => {
  const emptyBytes = hexToBytes("82a16c90a17402");
  assertEquals(
    await sha256Hex(emptyBytes),
    "0218ed9a4fbb0993757f17e5d08d089cb0c6ac851928ba1ba82d337d76c41c0c",
  );
  assertEquals(decodeHashtreeManifest(emptyBytes), {
    l: [],
    t: HASHTREE_LINK_DIR,
  });

  const singleBytes = hexToBytes(
    "82a16c9184a168c420ababababababababababababababababababababababababababababababababa16ea8746573742e747874a17364a17400a17402",
  );
  assertEquals(
    await sha256Hex(singleBytes),
    "16121fa792b3afc72ec8bfc1dc85060518b6adba1429973ecc12891165cbe67e",
  );
  assertEquals(decodeHashtreeManifest(singleBytes), {
    t: HASHTREE_LINK_DIR,
    l: [{ h: "ab".repeat(32), n: "test.txt", s: 100, t: HASHTREE_LINK_BLOB }],
  });

  const chunkedFileBytes = hexToBytes(
    "82a16c9283a168c420aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa17364a1740083a168c420bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbba17332a17400a17401",
  );
  assertEquals(
    await sha256Hex(chunkedFileBytes),
    "559b726c38295aa0ecbbaef43d438cc86dd63324a0c3e9426dc5f1d0285f483f",
  );
  assertEquals(decodeHashtreeManifest(chunkedFileBytes), {
    t: HASHTREE_LINK_FILE,
    l: [
      { h: "aa".repeat(32), s: 100, t: HASHTREE_LINK_BLOB },
      { h: "bb".repeat(32), s: 50, t: HASHTREE_LINK_BLOB },
    ],
  });

  const fanoutBytes = hexToBytes(
    "82a16c9284a168c4201111111111111111111111111111111111111111111111111111111111111111a16d83a5636f756e7402a56669727374a5612e747874a46c617374a5622e747874a1731ea1740284a168c4202222222222222222222222222222222222222222222222222222222222222222a16d83a5636f756e7401a56669727374a5632e747874a46c617374a5632e747874a17328a17402a17403",
  );
  assertEquals(
    await sha256Hex(fanoutBytes),
    "6626ab03b5468f417d888fa25fa22b48f5bcb7dfafb88eef34c638d167afc0a3",
  );
  const fanout = decodeHashtreeManifest(fanoutBytes);
  assertEquals(fanout.t, HASHTREE_LINK_FANOUT);
  assertEquals(fanout.l.length, 2);
  assertEquals(fanout.l[0].m?.first, "a.txt");
  assertEquals(fanout.l[1].m?.last, "c.txt");
});

Deno.test("decodeHashtreeManifest rejects encrypted links, trailing bytes, and invalid entries", () => {
  // Published mixed-suite-directory vector contains `k` fields and must be rejected.
  const encryptedDir = hexToBytes(
    "82a16c9485a168c42070b977414934faa6270f323f117d05dbcc412e9d7ba2354b4d0f88f60aad2461a16bc421012cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824a16ea363686ba17305a1740085a168c42070b977414934faa6270f323f117d05dbcc412e9d7ba2354b4d0f88f60aad2461a16bc4202cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824a16ea66c6567616379a17305a1740084a168c4202cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824a16ea5706c61696ea17305a1740085a168c420819b3a52aa2550b762399299892a6b613b7071c57d95787a1915310afd50fc7ba16bc421020202020202020202020202020202020202020202020202020202020202020202a16ea3726e64a17305a17400a17402",
  );
  assertThrows(() => decodeHashtreeManifest(encryptedDir), Error, "Encrypted");

  const withTrailing = concat([
    hexToBytes("82a16c90a17402"),
    new Uint8Array([0x00]),
  ]);
  assertThrows(() => decodeHashtreeManifest(withTrailing), Error, "Trailing");

  const duplicateNames = encodeManifest({
    t: 2,
    l: [
      { h: "11".repeat(32), n: "dup.txt", s: 1, t: 0 },
      { h: "22".repeat(32), n: "dup.txt", s: 2, t: 0 },
    ],
  });
  assertThrows(
    () => decodeHashtreeManifest(duplicateNames),
    Error,
    "Duplicate",
  );

  const traversalName = encodeManifest({
    t: 2,
    l: [{ h: "11".repeat(32), n: "../secret", s: 1, t: 0 }],
  });
  assertThrows(
    () => decodeHashtreeManifest(traversalName),
    Error,
    "Invalid directory entry",
  );

  const overlappingFanout = encodeManifest({
    t: 3,
    l: [
      {
        h: "11".repeat(32),
        m: { count: 1, first: "a.txt", last: "m.txt" },
        s: 1,
        t: 2,
      },
      {
        h: "22".repeat(32),
        m: { count: 1, first: "m.txt", last: "z.txt" },
        s: 1,
        t: 2,
      },
    ],
  });
  assertThrows(
    () => decodeHashtreeManifest(overlappingFanout),
    Error,
    "strictly ascending",
  );
});

Deno.test("resolveHashtreePath walks nested dirs, fanout nodes, index.html and 404.html", async () => {
  const blobs = new Map<string, Uint8Array>();
  async function put(bytes: Uint8Array): Promise<string> {
    const hash = await sha256Hex(bytes);
    blobs.set(hash, bytes);
    return hash;
  }
  const fetchBlob = (hash: string) => Promise.resolve(blobs.get(hash));

  const indexHash = await put(new TextEncoder().encode("<h1>Home</h1>"));
  const docsIndexHash = await put(new TextEncoder().encode("<h1>Docs</h1>"));
  const notFoundHash = await put(new TextEncoder().encode("<h1>Missing</h1>"));
  const chunk0 = await put(new TextEncoder().encode("hello "));
  const chunk1 = await put(new TextEncoder().encode("world"));
  const bigFileHash = await put(encodeManifest({
    t: 1,
    l: [
      { h: chunk0, s: 6, t: 0 },
      { h: chunk1, s: 5, t: 0 },
    ],
  }));

  const docsDirHash = await put(encodeManifest({
    t: 2,
    l: [{ h: docsIndexHash, n: "index.html", s: 13, t: 0 }],
  }));
  const child0Hash = await put(encodeManifest({
    t: 2,
    l: [
      { h: notFoundHash, n: "404.html", s: 16, t: 0 },
      { h: bigFileHash, n: "big.txt", s: 11, t: 1 },
    ],
  }));
  const child1Hash = await put(encodeManifest({
    t: 2,
    l: [
      { h: docsDirHash, n: "docs", s: 13, t: 2 },
      { h: indexHash, n: "index.html", s: 13, t: 0 },
    ],
  }));
  const rootHash = await put(encodeManifest({
    t: 3,
    l: [
      {
        h: child0Hash,
        m: { count: 2, first: "404.html", last: "big.txt" },
        s: 27,
        t: 2,
      },
      {
        h: child1Hash,
        m: { count: 2, first: "docs", last: "index.html" },
        s: 26,
        t: 2,
      },
    ],
  }));

  assertEquals(await resolveHashtreePath(rootHash, "/", fetchBlob), {
    status: "found",
    match: {
      path: "/index.html",
      sha256: indexHash,
      linkType: HASHTREE_LINK_BLOB,
      size: 13,
      is404: false,
    },
  });

  assertEquals(await resolveHashtreePath(rootHash, "/docs", fetchBlob), {
    status: "found",
    match: {
      path: "/docs/index.html",
      sha256: docsIndexHash,
      linkType: HASHTREE_LINK_BLOB,
      size: 13,
      is404: false,
    },
  });

  assertEquals(await resolveHashtreePath(rootHash, "/big.txt", fetchBlob), {
    status: "found",
    match: {
      path: "/big.txt",
      sha256: bigFileHash,
      linkType: HASHTREE_LINK_FILE,
      size: 11,
      is404: false,
    },
  });

  assertEquals(await resolveHashtreePath(rootHash, "/nope.html", fetchBlob), {
    status: "found",
    match: {
      path: "/404.html",
      sha256: notFoundHash,
      linkType: HASHTREE_LINK_BLOB,
      size: 16,
      is404: true,
    },
  });

  const plan = await collectHashtreeFileChunks(bigFileHash, fetchBlob);
  assertEquals(plan, {
    status: "ok",
    totalSize: 11,
    chunks: [
      { sha256: chunk0, size: 6 },
      { sha256: chunk1, size: 5 },
    ],
  });
});

Deno.test("parseSingleByteRange and selectChunkSlices slice across chunk boundaries", () => {
  assertEquals(parseSingleByteRange("bytes=0-3", 11), { start: 0, end: 3 });
  assertEquals(parseSingleByteRange("bytes=4-7", 11), { start: 4, end: 7 });
  assertEquals(parseSingleByteRange("bytes=-3", 11), { start: 8, end: 10 });
  assertEquals(parseSingleByteRange("bytes=20-30", 11), "unsatisfiable");
  assertEquals(parseSingleByteRange("bytes=0-1, 3-4", 11), "none");

  const chunks = [
    { sha256: "a".repeat(64), size: 6 },
    { sha256: "b".repeat(64), size: 5 },
  ];
  assertEquals(selectChunkSlices(chunks, 4, 7), [
    { sha256: "a".repeat(64), chunkSize: 6, sliceStart: 4, sliceEnd: 5 },
    { sha256: "b".repeat(64), chunkSize: 5, sliceStart: 0, sliceEnd: 1 },
  ]);
});
