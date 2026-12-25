import type { NostrEvent } from "applesauce-core/helpers";
import {
  getManifestAddressKey,
  getManifestClient,
  getManifestDescription,
  getManifestIdentifier,
  getManifestPathCount,
  getManifestTitle,
  getSiteAddressKind,
  getSnapshotParentAddress,
  isSiteManifestKind,
  isSnapshotManifest,
  SITE_MANIFEST_KINDS,
} from "./site-manifest.ts";

export type SiteSnapshotSummary = {
  id: string;
  pubkey: string;
  createdAt: number;
  pathCount?: number;
  title?: string;
  description?: string;
};

export type IndexedSite = {
  key: string;
  pubkey: string;
  identifier: string;
  kind: number;
  title?: string;
  description?: string;
  client?: string;
  /** Undefined when the files are listed in a Hashtree directory */
  pathCount?: number;
  manifestId: string;
  createdAt: number;
  snapshots: SiteSnapshotSummary[];
};

/**
 * Prefer the newest manifest per address. The naive loop overwrites by timeline order; if the
 * store yields events out of order, an older manifest could replace a newer one.
 */
export function buildIndexedSites(events: NostrEvent[]): IndexedSite[] {
  const sites = new Map<string, IndexedSite>();
  const snapshotsByParent = new Map<string, SiteSnapshotSummary[]>();

  for (const event of events) {
    if (isSnapshotManifest(event)) {
      const parent = getSnapshotParentAddress(event);
      if (!parent) continue;

      const key = getManifestAddressKey(parent);
      const snapshots = snapshotsByParent.get(key) ?? [];
      snapshots.push({
        id: event.id,
        pubkey: event.pubkey,
        createdAt: event.created_at,
        pathCount: getManifestPathCount(event),
        title: getManifestTitle(event),
        description: getManifestDescription(event),
      });
      snapshotsByParent.set(key, snapshots);
      continue;
    }

    if (!isSiteManifestKind(event.kind)) continue;

    const identifier = getManifestIdentifier(event);
    if (identifier === undefined) continue;

    // A site's flat and Hashtree manifests share one entry
    const key = getManifestAddressKey({
      kind: getSiteAddressKind(event.kind),
      pubkey: event.pubkey,
      identifier: identifier ?? "",
    });
    const existing = sites.get(key);
    if (
      existing && (event.created_at < existing.createdAt ||
        (event.created_at === existing.createdAt &&
          event.id >= existing.manifestId))
    ) {
      continue;
    }
    sites.set(key, {
      key,
      pubkey: event.pubkey,
      identifier: identifier ?? "",
      kind: event.kind,
      title: getManifestTitle(event),
      description: getManifestDescription(event),
      client: getManifestClient(event),
      pathCount: getManifestPathCount(event),
      manifestId: event.id,
      createdAt: event.created_at,
      snapshots: [],
    });
  }

  for (const [key, snapshots] of snapshotsByParent) {
    const site = sites.get(key);
    if (!site) continue;

    snapshots.sort((a, b) => {
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return a.id.localeCompare(b.id);
    });
    site.snapshots = snapshots;
  }

  return [...sites.values()].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return a.key.localeCompare(b.key);
  });
}

export function getIndexedSiteByAddress(
  events: NostrEvent[],
  kind: number,
  pubkey: string,
  identifier: string,
): IndexedSite | undefined {
  const key = getManifestAddressKey({
    kind: getSiteAddressKind(kind),
    pubkey,
    identifier,
  });
  return buildIndexedSites(events).find((site) => site.key === key);
}

export function getSiteIndexEvents(events: NostrEvent[]): NostrEvent[] {
  return events.filter((event) => SITE_MANIFEST_KINDS.includes(event.kind));
}
