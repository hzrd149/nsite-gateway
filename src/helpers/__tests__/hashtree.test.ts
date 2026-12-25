import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import {
  collectHashtreeFileChunks,
  decodeHashtreeManifest,
  decryptHashtreeBlob,
  HASHTREE_LINK_BLOB,
  HASHTREE_LINK_DIR,
  HASHTREE_LINK_FANOUT,
  HASHTREE_LINK_FILE,
  parseSingleByteRange,
  resolveHashtreePath,
  selectChunkSlices,
} from "../hashtree.ts";
import {
  concat,
  encodeManifest,
  HashtreeFixture,
  hexToBytes,
  sha256Hex,
} from "../testing/hashtree.ts";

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

Deno.test("decodeHashtreeManifest reads plain, encrypted and legacy links", () => {
  // Published mixed-suite-directory vector
  const mixedDir = hexToBytes(
    "82a16c9485a168c42070b977414934faa6270f323f117d05dbcc412e9d7ba2354b4d0f88f60aad2461a16bc421012cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824a16ea363686ba17305a1740085a168c42070b977414934faa6270f323f117d05dbcc412e9d7ba2354b4d0f88f60aad2461a16bc4202cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824a16ea66c6567616379a17305a1740084a168c4202cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824a16ea5706c61696ea17305a1740085a168c420819b3a52aa2550b762399299892a6b613b7071c57d95787a1915310afd50fc7ba16bc421020202020202020202020202020202020202020202020202020202020202020202a16ea3726e64a17305a17400a17402",
  );
  const chkKey =
    "012cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  assertEquals(
    decodeHashtreeManifest(mixedDir).l.map((link) => [link.n, link.k]),
    [
      ["chk", chkKey],
      ["legacy", chkKey],
      ["plain", undefined],
      ["rnd", "02".repeat(33)],
    ],
  );

  const unknownSuite = encodeManifest({
    t: 2,
    l: [{ h: "11".repeat(32), k: "05".repeat(33), n: "a", s: 1, t: 0 }],
  });
  assertThrows(() => decodeHashtreeManifest(unknownSuite), Error, "suite");

  for (const compressedSuite of ["03", "04"]) {
    const compressedDir = encodeManifest({
      t: 2,
      l: [{
        h: "11".repeat(32),
        k: `${compressedSuite}${"ab".repeat(32)}`,
        n: "sub",
        s: 1,
        t: 2,
      }],
    });
    assertThrows(() => decodeHashtreeManifest(compressedDir), Error, "leaf");

    const compressedFileManifest = encodeManifest({
      t: 2,
      l: [{
        h: "11".repeat(32),
        k: `${compressedSuite}${"ab".repeat(32)}`,
        n: "big.bin",
        s: 100,
        t: 1,
      }],
    });
    assertThrows(
      () => decodeHashtreeManifest(compressedFileManifest),
      Error,
      "leaf",
    );
  }
});

Deno.test("decryptHashtreeBlob matches published hashtree-spec vectors", async () => {
  const hello = new TextEncoder().encode("hello");
  const chk = hexToBytes("c65308d9c8649ff1c59820d0b3a030db34ad00f92d");
  const chkKey =
    "012cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  assertEquals(await decryptHashtreeBlob(chk, chkKey), hello);

  const rnd = hexToBytes(
    "000102030405060708090a0b216d8e96be582844fc3a4e2a23eecfbe1a29cd5b6b",
  );
  assertEquals(await decryptHashtreeBlob(rnd, "02".repeat(33)), hello);

  // Published chk-deflate-hello-repeat and rnd-deflate-hello-repeat vectors
  const helloRepeat = new TextEncoder().encode(
    "hello hello hello hello hello hello hello hello",
  );
  const chkDeflate = hexToBytes(
    "979b95402c9eb35316c7a5173276f6d55b2f4b37d8ba7b9857b583",
  );
  const chkDeflateKey =
    "033b5a6262aa129244644e8ce77744dd42d99838642cb52d5e2c3efe0761db9ab7";
  assertEquals(
    await decryptHashtreeBlob(chkDeflate, chkDeflateKey, {
      expectedSize: helloRepeat.length,
    }),
    helloRepeat,
  );

  const rndDeflate = hexToBytes(
    "000102030405060708090a0bf0ccdeb85d379ab8c1a33824d3ba52af95a8aeec6a0ef8a5d1727a",
  );
  const rndDeflateKey = `04${"04".repeat(32)}`;
  assertEquals(
    await decryptHashtreeBlob(rndDeflate, rndDeflateKey, {
      expectedSize: helloRepeat.length,
    }),
    helloRepeat,
  );

  // Size limit and exact expectedSize enforcement for compressed leaves
  await assertRejects(() =>
    decryptHashtreeBlob(chkDeflate, chkDeflateKey, {
      expectedSize: helloRepeat.length - 1,
    })
  );
  await assertRejects(() =>
    decryptHashtreeBlob(chkDeflate, chkDeflateKey, {
      expectedSize: helloRepeat.length + 1,
    })
  );
  await assertRejects(() =>
    decryptHashtreeBlob(chkDeflate, chkDeflateKey, { maxSize: 16 })
  );

  // Compressed leaf round-trip via HashtreeFixture
  const fixture = new HashtreeFixture();
  const body = new TextEncoder().encode("repeat-me ".repeat(500));
  for (const suite of ["chk-deflate", "rnd-deflate"] as const) {
    const stored = await fixture.put(body, suite);
    assertEquals(
      await decryptHashtreeBlob(fixture.blobs.get(stored.h)!, stored.k!, {
        expectedSize: body.length,
      }),
      body,
    );
  }

  await assertRejects(() => decryptHashtreeBlob(chk, `01${"00".repeat(32)}`));
  await assertRejects(() => decryptHashtreeBlob(rnd, `02${"00".repeat(32)}`));
  await assertRejects(() =>
    decryptHashtreeBlob(rnd.slice(0, 20), "02".repeat(33))
  );
  await assertRejects(() => decryptHashtreeBlob(chk, chkKey.slice(2)));
});

Deno.test("decodeHashtreeManifest rejects trailing bytes and invalid entries", () => {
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

  assertEquals(
    await resolveHashtreePath({ sha256: rootHash }, "/", fetchBlob),
    {
      status: "found",
      match: {
        path: "/index.html",
        sha256: indexHash,
        linkType: HASHTREE_LINK_BLOB,
        size: 13,
        is404: false,
      },
    },
  );

  assertEquals(
    await resolveHashtreePath({ sha256: rootHash }, "/docs", fetchBlob),
    {
      status: "found",
      match: {
        path: "/docs/index.html",
        sha256: docsIndexHash,
        linkType: HASHTREE_LINK_BLOB,
        size: 13,
        is404: false,
      },
    },
  );

  assertEquals(
    await resolveHashtreePath({ sha256: rootHash }, "/big.txt", fetchBlob),
    {
      status: "found",
      match: {
        path: "/big.txt",
        sha256: bigFileHash,
        linkType: HASHTREE_LINK_FILE,
        size: 11,
        is404: false,
      },
    },
  );

  assertEquals(
    await resolveHashtreePath({ sha256: rootHash }, "/nope.html", fetchBlob),
    {
      status: "found",
      match: {
        path: "/404.html",
        sha256: notFoundHash,
        linkType: HASHTREE_LINK_BLOB,
        size: 16,
        is404: true,
      },
    },
  );

  const plan = await collectHashtreeFileChunks(
    { sha256: bigFileHash },
    fetchBlob,
  );
  assertEquals(plan, {
    status: "ok",
    totalSize: 11,
    chunks: [
      { sha256: chunk0, size: 6 },
      { sha256: chunk1, size: 5 },
    ],
  });
});

for (const suite of ["chk", "rnd"] as const) {
  Deno.test(`resolveHashtreePath reads a ${suite} encrypted tree with its root key`, async () => {
    const tree = new HashtreeFixture();
    const text = (value: string) => new TextEncoder().encode(value);
    const chunk0 = await tree.put(text("hello "), suite);
    const chunk1 = await tree.put(text("world"), suite);
    const big = await tree.put(
      encodeManifest({
        t: 1,
        l: [{ ...chunk0, s: 6, t: 0 }, { ...chunk1, s: 5, t: 0 }],
      }),
      suite,
    );
    const page = await tree.put(text("<p>post</p>"), suite);
    const blog = await tree.put(
      encodeManifest({ t: 2, l: [{ ...page, n: "index.html", s: 11, t: 0 }] }),
      suite,
    );
    // A public branch may sit inside an encrypted tree
    const open = await tree.put(text("open"));
    const root = await tree.put(
      encodeManifest({
        t: 2,
        l: [
          { ...big, n: "big.txt", s: 11, t: 1 },
          { ...blog, n: "blog", s: 11, t: 2 },
          { ...open, n: "open.txt", s: 4, t: 0 },
        ],
      }),
      suite,
    );
    const ref = { sha256: root.h, key: root.k };

    assertEquals(await resolveHashtreePath(ref, "/blog/", tree.fetch), {
      status: "found",
      match: {
        sha256: page.h,
        key: page.k,
        path: "/blog/index.html",
        linkType: HASHTREE_LINK_BLOB,
        size: 11,
        is404: false,
      },
    });
    assertEquals(await resolveHashtreePath(ref, "/open.txt", tree.fetch), {
      status: "found",
      match: {
        sha256: open.h,
        path: "/open.txt",
        linkType: HASHTREE_LINK_BLOB,
        size: 4,
        is404: false,
      },
    });
    assertEquals(
      await collectHashtreeFileChunks(
        { sha256: big.h, key: big.k },
        tree.fetch,
      ),
      {
        status: "ok",
        totalSize: 11,
        chunks: [
          { sha256: chunk0.h, key: chunk0.k, size: 6 },
          { sha256: chunk1.h, key: chunk1.k, size: 5 },
        ],
      },
    );

    // Without the key, or with the wrong one, the site can't be read
    for (const key of [undefined, page.k]) {
      const { status } = await resolveHashtreePath(
        { sha256: root.h, key },
        "/open.txt",
        tree.fetch,
      );
      assertEquals(status, "invalid");
    }
  });
}

Deno.test("resolveHashtreePath decodes each segment after splitting the path", async () => {
  const tree = new HashtreeFixture();
  const file = await tree.put(new TextEncoder().encode("x"));
  const dir = await tree.put(encodeManifest({
    t: 2,
    l: [{ ...file, n: "index.html", s: 1, t: 0 }],
  }));
  const root = await tree.put(encodeManifest({
    t: 2,
    l: [
      { ...file, n: "a b.txt", s: 1, t: 0 },
      { ...dir, n: "v1.2", s: 1, t: 2 },
    ],
  }));
  const resolve = async (path: string) => {
    const result = await resolveHashtreePath(
      { sha256: root.h },
      path,
      tree.fetch,
    );
    return result.status === "found" ? result.match.path : result.status;
  };
  assertEquals(await resolve("/a%20b.txt"), "/a b.txt");
  assertEquals(await resolve("/v1.2/"), "/v1.2/index.html");
  // An encoded slash is part of a name, not a separator
  assertEquals(await resolve("/v1.2%2Findex.html"), "not-found");
  assertEquals(await resolve("/a%20b.txt/"), "not-found");
  assertEquals(await resolve("/%E0%A4%A"), "not-found");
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
