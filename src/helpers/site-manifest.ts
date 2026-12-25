import { extname, join } from "@std/path/posix";
import { getRelaysFromList } from "applesauce-common/helpers";
import { getBlossomServers, isBlobHash } from "./blossom.ts";
import { type HashtreeRef, isManifestHashtreeKey } from "./hashtree.ts";
import {
  getOrComputeCachedValue,
  getReplaceableIdentifier,
  getTagValue,
  type NostrEvent,
} from "applesauce-core/helpers";

export const ROOT_SITE_MANIFEST_KIND = 15128;
export const NAMED_SITE_MANIFEST_KIND = 35128;
export const MANIFEST_SNAPSHOT_KIND = 5128;

// The same site types, with files listed in a Hashtree directory on Blossom
export const HASHTREE_ROOT_SITE_KIND = 15138;
export const HASHTREE_NAMED_SITE_KIND = 35138;
export const HASHTREE_SNAPSHOT_KIND = 5138;

export const SITE_MANIFEST_KINDS = [
  ROOT_SITE_MANIFEST_KIND,
  NAMED_SITE_MANIFEST_KIND,
  MANIFEST_SNAPSHOT_KIND,
  HASHTREE_ROOT_SITE_KIND,
  HASHTREE_NAMED_SITE_KIND,
  HASHTREE_SNAPSHOT_KIND,
];
export const SNAPSHOT_KINDS = [MANIFEST_SNAPSHOT_KIND, HASHTREE_SNAPSHOT_KIND];

export const ManifestPathsSymbol = Symbol.for("ManifestPaths");

export type ManifestAddress = {
  kind: number;
  pubkey: string;
  identifier: string;
};

export function isSiteManifestKind(kind: number): boolean {
  return isRootSiteKind(kind) || kind === NAMED_SITE_MANIFEST_KIND ||
    kind === HASHTREE_NAMED_SITE_KIND;
}

function isRootSiteKind(kind: number): boolean {
  return kind === ROOT_SITE_MANIFEST_KIND || kind === HASHTREE_ROOT_SITE_KIND;
}

/**
 * The kind that identifies a site regardless of its manifest format. Both
 * formats share one address, so sites are always keyed by the flat kind.
 */
export function getSiteAddressKind(kind: number): number {
  if (kind === HASHTREE_ROOT_SITE_KIND) return ROOT_SITE_MANIFEST_KIND;
  if (kind === HASHTREE_NAMED_SITE_KIND) return NAMED_SITE_MANIFEST_KIND;
  return kind;
}

/** Both manifest kinds a site address can resolve to, flat first */
export function getManifestKindsForAddress(kind: number): number[] {
  switch (getSiteAddressKind(kind)) {
    case ROOT_SITE_MANIFEST_KIND:
      return [ROOT_SITE_MANIFEST_KIND, HASHTREE_ROOT_SITE_KIND];
    case NAMED_SITE_MANIFEST_KIND:
      return [NAMED_SITE_MANIFEST_KIND, HASHTREE_NAMED_SITE_KIND];
    default:
      return [kind];
  }
}

export function isSnapshotManifest(manifest: NostrEvent): boolean {
  return SNAPSHOT_KINDS.includes(manifest.kind);
}

export function isHashtreeManifest(manifest: NostrEvent): boolean {
  return manifest.kind === HASHTREE_ROOT_SITE_KIND ||
    manifest.kind === HASHTREE_NAMED_SITE_KIND ||
    manifest.kind === HASHTREE_SNAPSHOT_KIND;
}

/** Newest event by NIP-01 replaceable rules: latest, then lowest id */
export function getNewestManifest(
  manifests: Iterable<NostrEvent | undefined>,
): NostrEvent | undefined {
  let newest: NostrEvent | undefined;
  for (const manifest of manifests) {
    if (
      manifest &&
      (!newest || manifest.created_at > newest.created_at ||
        (manifest.created_at === newest.created_at && manifest.id < newest.id))
    ) {
      newest = manifest;
    }
  }
  return newest;
}

export function getManifestAddressKey(address: ManifestAddress): string {
  return `${address.kind}:${address.pubkey}:${address.identifier}`;
}

export function parseManifestAddress(
  value: string,
): ManifestAddress | undefined {
  const match = value.match(/^(\d+):([0-9a-f]{64}):(.*)$/i);
  if (!match) return undefined;

  const kind = Number(match[1]);
  const pubkey = match[2].toLowerCase();
  const identifier = match[3] ?? "";
  if (!Number.isInteger(kind)) return undefined;

  return { kind, pubkey, identifier };
}

/** The site a snapshot was made from, as a format-independent site address */
export function getSnapshotParentAddress(
  manifest: NostrEvent,
): ManifestAddress | undefined {
  if (!isSnapshotManifest(manifest)) return undefined;

  const value = manifest.tags.find((tag) => tag[0] === "a" && tag[1])?.[1];
  if (!value) return undefined;

  const parsed = parseManifestAddress(value);
  if (!parsed || !isSiteManifestKind(parsed.kind)) return undefined;
  return { ...parsed, kind: getSiteAddressKind(parsed.kind) };
}

/** Gets the path map of a flat manifest event. Hashtree manifests have none. */
export function getManifestPaths(manifest: NostrEvent): Map<string, string> {
  if (isHashtreeManifest(manifest)) return new Map();
  return getOrComputeCachedValue(
    manifest,
    ManifestPathsSymbol,
    () =>
      manifest.tags.filter((t) => t[0] === "path" && t[1]).reduce(
        (map, tag) => {
          if (isBlobHash(tag[2])) map.set(join("/", tag[1]), tag[2]);
          return map;
        },
        new Map<string, string>(),
      ),
  );
}

export type ManifestPathMatch = {
  path: string;
  sha256: string;
  is404: boolean;
};

/** Resolves a request path to a manifest path and sha256 hash */
export function resolveManifestPath(
  manifest: NostrEvent,
  requestPath: string,
): ManifestPathMatch | undefined {
  const paths = getManifestPaths(manifest);
  const normalized = join("/", requestPath);

  // Check for exact match
  const exact = paths.get(normalized);
  if (exact) return { path: normalized, sha256: exact, is404: false };

  // Check for index.html fallback
  if (extname(normalized) === "") {
    const indexPath = join(normalized, "index.html");
    const index = paths.get(indexPath);
    if (index) return { path: indexPath, sha256: index, is404: false };
  }

  // Check for 404 fallback
  const notFound = paths.get("/404.html");
  if (notFound) {
    return { path: "/404.html", sha256: notFound, is404: true };
  }

  return undefined;
}

/** Number of files listed in the event, or undefined for Hashtree manifests */
export function getManifestPathCount(manifest: NostrEvent): number | undefined {
  return isHashtreeManifest(manifest)
    ? undefined
    : getManifestPaths(manifest).size;
}

/** Returns the root directory of a Hashtree manifest, or undefined if invalid */
export function getManifestHashtreeRoot(
  manifest: NostrEvent,
): HashtreeRef | undefined {
  if (!isHashtreeManifest(manifest)) return undefined;
  const roots = manifest.tags.filter((t) => t[0] === "x");
  const keys = manifest.tags.filter((t) => t[0] === "key");
  if (roots.length !== 1 || !isBlobHash(roots[0][1])) return undefined;
  if (keys.length === 0) return { sha256: roots[0][1] };
  if (keys.length !== 1 || !isManifestHashtreeKey(keys[0][1])) return undefined;
  return { sha256: roots[0][1], key: keys[0][1] };
}

/** Returns the relays listed in a manifest event */
export function getManifestRelays(manifest: NostrEvent): string[] {
  return getRelaysFromList(manifest);
}

/** Returns the servers listed in a manifest event */
export function getManifestServers(manifest: NostrEvent): string[] {
  return getBlossomServers(manifest.tags);
}

/** Returns the identifier of a manifest event */
export function getManifestIdentifier(manifest: NostrEvent): string | null {
  return isRootSiteKind(manifest.kind)
    ? null
    : getReplaceableIdentifier(manifest);
}

export function getManifestTitle(manifest: NostrEvent): string | undefined {
  return getTagValue(manifest, "title");
}

export function getManifestDescription(
  manifest: NostrEvent,
): string | undefined {
  return getTagValue(manifest, "description");
}

export function getManifestSource(manifest: NostrEvent): string | undefined {
  return getTagValue(manifest, "source");
}

export function getManifestClient(manifest: NostrEvent): string | undefined {
  return getTagValue(manifest, "client");
}
