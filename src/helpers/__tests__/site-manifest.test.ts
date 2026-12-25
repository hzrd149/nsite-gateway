import { assertEquals } from "jsr:@std/assert";
import type { NostrEvent } from "applesauce-core/helpers";
import {
  getManifestAddressKey,
  getManifestHashtreeRoot,
  getManifestIdentifier,
  getManifestKindsForAddress,
  getManifestPathCount,
  getManifestPaths,
  getNewestManifest,
  getSnapshotParentAddress,
  HASHTREE_NAMED_SITE_KIND,
  HASHTREE_ROOT_SITE_KIND,
  HASHTREE_SNAPSHOT_KIND,
  isSiteManifestKind,
  parseManifestAddress,
  resolveManifestPath,
} from "../site-manifest.ts";

const pubkey = "ab".repeat(32);

function manifest(tags: string[][] = [], kind = 35128): NostrEvent {
  return {
    id: "1".repeat(64),
    pubkey,
    kind,
    created_at: 100,
    content: "",
    sig: "0".repeat(128),
    tags,
  };
}

Deno.test("manifest addresses preserve colon-containing and empty identifiers", () => {
  for (const identifier of ["", "blog", "blog:release:1"]) {
    const address = { kind: 35128, pubkey, identifier };
    assertEquals(parseManifestAddress(getManifestAddressKey(address)), address);
  }
  assertEquals(parseManifestAddress(`15128:${pubkey.toUpperCase()}:`), {
    kind: 15128,
    pubkey,
    identifier: "",
  });
});

Deno.test("manifest addresses reject malformed kinds, keys, and separators", () => {
  for (
    const value of [
      "",
      `35128:${pubkey}`,
      `-1:${pubkey}:blog`,
      `1.5:${pubkey}:blog`,
      `35128:${"g".repeat(64)}:blog`,
      `35128:${"a".repeat(63)}:blog`,
      `35128:${"a".repeat(65)}:blog`,
    ]
  ) {
    assertEquals(parseManifestAddress(value), undefined, value);
  }
});

Deno.test("only root and named manifests are site manifest kinds", () => {
  for (const kind of [15128, 35128]) {
    assertEquals(isSiteManifestKind(kind), true);
  }
  for (const kind of [0, 1, 5128, 35129]) {
    assertEquals(isSiteManifestKind(kind), false);
  }
});

Deno.test("snapshot parents require a snapshot and a valid site address", () => {
  const address = `35128:${pubkey}:blog`;
  assertEquals(getSnapshotParentAddress(manifest([["a", address]], 5128)), {
    kind: 35128,
    pubkey,
    identifier: "blog",
  });
  for (
    const event of [
      manifest([["a", address]]),
      manifest([], 5128),
      manifest([["a", "invalid"]], 5128),
      manifest([["a", `1:${pubkey}:blog`]], 5128),
    ]
  ) assertEquals(getSnapshotParentAddress(event), undefined);
});

Deno.test("manifest paths normalize relative paths and use the last duplicate", () => {
  const event = manifest([
    ["title", "Ignored"],
    ["path", ""],
    ["path", "assets/../index.html", "a".repeat(64)],
    ["path", "/index.html", "b".repeat(64)],
    ["path", "assets//main.css", "c".repeat(64)],
  ]);
  assertEquals(
    getManifestPaths(event),
    new Map([
      ["/index.html", "b".repeat(64)],
      ["/assets/main.css", "c".repeat(64)],
    ]),
  );
});

Deno.test("manifest path resolution prefers exact files over directory indexes", () => {
  const event = manifest([
    ["path", "/docs", "a".repeat(64)],
    ["path", "/docs/index.html", "b".repeat(64)],
    ["path", "/404.html", "c".repeat(64)],
  ]);
  assertEquals(resolveManifestPath(event, "docs"), {
    path: "/docs",
    sha256: "a".repeat(64),
    is404: false,
  });
});

Deno.test("manifest path resolution serves root and nested directory indexes", () => {
  const event = manifest([
    ["path", "/index.html", "a".repeat(64)],
    ["path", "/docs/index.html", "b".repeat(64)],
  ]);
  for (const path of ["/", ""]) {
    assertEquals(resolveManifestPath(event, path), {
      path: "/index.html",
      sha256: "a".repeat(64),
      is404: false,
    });
  }
  for (const path of ["docs", "/docs/", "/other/../docs"]) {
    assertEquals(resolveManifestPath(event, path), {
      path: "/docs/index.html",
      sha256: "b".repeat(64),
      is404: false,
    });
  }
});

Deno.test("missing files use custom 404 without treating file extensions as directories", () => {
  const event = manifest([
    ["path", "/app.js/index.html", "a".repeat(64)],
    ["path", "/404.html", "b".repeat(64)],
  ]);
  for (const path of ["/app.js", "/unknown", "/unknown/file.css"]) {
    assertEquals(resolveManifestPath(event, path), {
      path: "/404.html",
      sha256: "b".repeat(64),
      is404: true,
    });
  }
  assertEquals(resolveManifestPath(event, "/404.html"), {
    path: "/404.html",
    sha256: "b".repeat(64),
    is404: false,
  });
  assertEquals(resolveManifestPath(manifest(), "/missing"), undefined);
});

Deno.test("root manifests ignore d tags while named manifests retain identifiers", () => {
  assertEquals(
    getManifestIdentifier(manifest([["d", "ignored"]], 15128)),
    null,
  );
  assertEquals(getManifestIdentifier(manifest([["d", "blog"]])), "blog");
});

Deno.test("invalid path hashes cannot become fetch targets or overwrite valid paths", () => {
  const hash = "a".repeat(64);
  const event = manifest([
    ["path", "/index.html", hash],
    ["path", "/index.html", "http://169.254.169.254/latest/meta-data/"],
    ["path", "/local", "etc/passwd"],
    ["path", "/file", "file:///etc/passwd"],
    ["path", "/missing"],
    ["path", "/uppercase", "A".repeat(64)],
    ["path", "/short", "a".repeat(63)],
    ["path", "/long", "a".repeat(65)],
    ["path", "/nonhex", "g".repeat(64)],
  ]);
  assertEquals(getManifestPaths(event), new Map([["/index.html", hash]]));
});

Deno.test("getManifestHashtreeRoot requires one root and a valid optional key", () => {
  const sha256 = "c".repeat(64);
  const key = `01${"d".repeat(64)}`;
  const root = (tags: string[][], kind = HASHTREE_NAMED_SITE_KIND) =>
    getManifestHashtreeRoot(manifest(tags, kind));

  for (
    const kind of [
      HASHTREE_ROOT_SITE_KIND,
      HASHTREE_NAMED_SITE_KIND,
      HASHTREE_SNAPSHOT_KIND,
    ]
  ) {
    assertEquals(root([["x", sha256]], kind), { sha256 });
  }
  assertEquals(root([["x", sha256], ["key", key]]), { sha256, key });

  assertEquals(root([]), undefined);
  assertEquals(root([["x", sha256], ["x", "a".repeat(64)]]), undefined);
  assertEquals(root([["x", sha256.toUpperCase()]]), undefined);
  assertEquals(root([["x", sha256], ["key", key], ["key", key]]), undefined);
  // Unprefixed, unknown suite and uppercase keys
  for (const bad of [key.slice(2), `03${key.slice(2)}`, key.toUpperCase()]) {
    assertEquals(root([["x", sha256], ["key", bad]]), undefined);
  }
  // Flat manifests never have a root, whatever their tags say
  assertEquals(root([["x", sha256, "hashtree"]], 35128), undefined);
});

Deno.test("Hashtree manifests ignore path tags and list no files", () => {
  const event = manifest([
    ["x", "c".repeat(64)],
    ["path", "/index.html", "a".repeat(64)],
  ], HASHTREE_NAMED_SITE_KIND);
  assertEquals(getManifestPaths(event).size, 0);
  assertEquals(getManifestPathCount(event), undefined);
  assertEquals(resolveManifestPath(event, "/"), undefined);
});

Deno.test("both manifest formats share one site address", () => {
  assertEquals(getManifestKindsForAddress(15138), [15128, 15138]);
  assertEquals(getManifestKindsForAddress(35128), [35128, 35138]);
  assertEquals(getManifestKindsForAddress(30023), [30023]);
  assertEquals(
    getSnapshotParentAddress(
      manifest([["a", `35138:${pubkey}:blog`]], HASHTREE_SNAPSHOT_KIND),
    ),
    { kind: 35128, pubkey, identifier: "blog" },
  );
});

Deno.test("getNewestManifest prefers the latest event, then the lowest id", () => {
  const at = (created_at: number, id: string) => ({
    ...manifest(),
    created_at,
    id: id.repeat(64),
  });
  const [older, newer, tied] = [at(1, "a"), at(2, "c"), at(2, "b")];
  assertEquals(getNewestManifest([older, newer]), newer);
  assertEquals(getNewestManifest([newer, older]), newer);
  assertEquals(getNewestManifest([newer, tied]), tied);
  assertEquals(getNewestManifest([tied, newer]), tied);
  assertEquals(getNewestManifest([undefined, older]), older);
  assertEquals(getNewestManifest([undefined, undefined]), undefined);
});
