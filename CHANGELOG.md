# nsite-gateway

## Unreleased

### Minor Changes

- Serve sites whose files are listed in a Hashtree directory on Blossom, from
  manifest kinds `15138` (root), `35138` (named) and `5138` (snapshot). Large
  directories, chunked files, `HEAD`, `ETag` and byte ranges are supported.
  Encrypted trees are decrypted with the key in the manifest's `key` tag. When a
  site has both a flat and a Hashtree manifest, the newest is used.

### Patch Changes

- Find root sites on the publisher's relays. Lookups asked for an empty `d` tag,
  which root manifests don't have, so only root sites already found by relay
  sync could be served.

## 3.10.0

### Minor Changes

- Run the packaged gateway with `nix run` or deploy it as a NixOS service.

## 3.9.2

### Patch Changes

- Pin the Nix test runner to Deno 2.9.9 to fix CVE-2026-143945.

## 3.9.1

### Patch Changes

- Update the Docker image to Deno 2.9.9 to fix CVE-2026-143945 in V8's
  `JSON.parse()`.

## 3.9.0

### Minor Changes

- Serve compressible files (HTML, JavaScript, CSS, JSON, SVG, Wasm and other
  text types) with Brotli or gzip content coding, as NIP-5A now allows. Copies
  are made once per blob on a background worker thread, checked against the
  blob's SHA-256, stored next to it in `BLOB_CACHE_DIR` and counted against
  `BLOB_CACHE_BYTES`. Responses add `Vary: Accept-Encoding` and a separate ETag
  per coding; range requests stay uncompressed. `BLOB_COMPRESS_MAX_BYTES`
  (default 16 MiB, `0` disables) limits which blobs are compressed. Downgrading
  requires deleting the `.br` and `.gz` files from the blob cache directory.

### Patch Changes

- Rename the misspelled `RLEAY_SYNC_INTERVAL` setting to `RELAY_SYNC_INTERVAL`.
  The old name still works when the new one is unset, and logs a deprecation
  warning at startup.

## 3.8.1

### Patch Changes

- Re-check cached site manifests on the publisher's relays once they are older
  than `MANIFEST_STALE_TIME` (default 300 seconds), so sites no longer stay on
  an old version when relay sync misses an update. The cached manifest is served
  while the check runs in the background. A request for a path missing from the
  cached manifest triggers an early check, at most every 30 seconds per site.

## 3.8.0

### Minor Changes

- Store visit counts and serve logs in a dedicated SQLite stats database
  (`STATS_PATH`, default `./data/stats.db`) instead of the KV cache, so clearing
  the cache keeps them. Existing KV stats are imported once on startup. Daily
  stats and serve logs are kept for `STATS_RETENTION_DAYS` (default 90).
- Track bot page views, file requests, not-found and unavailable responses per
  site, plus per-path request counts, and show them on site status pages.
- Persist gateway request counters (by status class, site/gateway and blob cache
  outcome), cumulative blob cache metrics and total uptime across restarts.
  `/health` adds `firstStartedAt`, `totalUptime`, `requests` and
  `blobCacheTotals`.
- Render the home, trending, site and author pages immediately after a restart
  from a saved directory snapshot and author names, until relays re-sync. The
  last relay sync time and profile lookup times also survive restarts.

### Patch Changes

- Fix lost visit counts and serve-log records on graceful shutdown: buffered
  stats are now flushed before the KV store closes.

## 3.7.1

### Patch Changes

- Support large cold-app preload bursts with 512 queued fills, 1024 global cold
  waiters, a separate 32-request per-hash cap, publisher-round-robin dispatch
  and a configurable 120-second queue deadline. Active fills remain limited to
  two, with disk reserved only on dispatch.
- Queue warm reads behind the existing 128-reader bound (up to 1024 waiting
  requests), with deadline, cancellation and shutdown cleanup.

- Fix flaky HTTP disconnect integration tests by accepting both body
  cancellation and request abort, while still verifying cache reader cleanup.
- Simplify the README by removing the codebase map and update contributing
  links.

## 3.7.0

### Minor Changes

- Redesign gateway pages with directory search, sortable site listings, author
  pages, trending sites and daily visit counts. Listings use cached snapshots
  instead of waiting on relays.
- Add cache-only publisher diagnostics and a JSON `/health` endpoint. `/status`
  now redirects to `/sites`.
- Show a temporary, non-cacheable loading page for cold browser visits, with
  bounded background fetching and progress polling. Crawlers and scripts still
  wait for the real response; set `SITE_LOADING_PAGE=false` to disable.
- Verify complete Blossom downloads before serving any bytes, using a bounded,
  persistent disk cache shared by content hash. Support HEAD, ranges and
  conditional requests from verified files.
- Reconcile manifests and deletions with NIP-77 sync and paginated fallback. Add
  configurable hydration deadlines, progress timeouts and historical lookback.

### Patch Changes

- Isolate Blossom discovery and source hints by publisher; validate manifest
  hashes, source URLs and redirect destinations.
- Fix cancelled-fill cleanup and bound discovery, downloads and idle readers.
  Skip source discovery for verified cache hits.
- Improve author profile loading, cache metrics and per-request timing logs.
- Centralize Deno permissions and add an opt-in public-IPv4 network profile.
- Expand cache and network integration tests, add a relay hydration benchmark,
  and split configuration, deployment and contribution guides out of the README.

### Upgrade Notes

- Use Deno 2.9.8 or newer. The verified cache requires a private, owned local
  directory; allow disk headroom beyond `BLOB_CACHE_BYTES` (default 1 GiB).
  `VERIFY_WORKER_POOL_MAX` is replaced by `BLOB_CACHE_*` limits.
- Cold requests now wait for complete verification; there is no unverified
  fallback. Cache saturation returns 503 with `Retry-After`.
- `start:public:ipv4` requires a public bind address, public upstream services
  and external IPv6 egress restrictions. Default launch modes still allow
  unrestricted networking. See [deployment](docs/deployment.md).

## 3.6.7

### Patch Changes

- Add deployment-configurable site cache freshness with `SITE_CACHE_MAX_AGE`
- Require revalidation after cached site responses become stale
- Evaluate ETag conditions before range requests and use consistent
  Last-Modified headers
- Add unit coverage and GitHub and Nix CI test workflows
- Skip GHCR login and image pushes for fork pull requests

## 3.6.6

### Patch Changes

- Update the Docker base image to Deno 2.9.8
- Upgrade applesauce packages to v7 and refresh their dependencies
- Restore event expiration tracking with the upstream timer-clamping fix
- Update Hono

## 3.6.5

### Patch Changes

- Prefer path-derived MIME types over upstream Blossom `Content-Type` headers

## 3.6.4

### Patch Changes

- Disable event expiration tracking to prevent far-future NIP-40 expirations
  from causing a timer hot loop

## 3.6.3

### Patch Changes

- Skip hostname resolution for gateway root hosts

## 3.6.2

### Patch Changes

- Update nsyte link int 404 page

## 3.6.1

### Patch Changes

- Tighten host-server compliance with the updated nsite spec by returning 404
  for invalid unresolved hostnames, requiring manifest or kind `10063` blossom
  server hints, and forwarding blob `Content-Type` headers correctly

## 3.6.0

### Minor Changes

- Show the deploy client (e.g. nsyte) used to publish an nsite in status views,
  with links to known clients

## 3.5.1

### Patch Changes

- Sync kind 5 delete events during relay hydration and periodic nsite sync

## 3.5.0

### Minor Changes

- Add support for curation

### Patch Changes

- Pin applesauce version to v6

## 3.4.0

### Minor Changes

- Add support for site snapshots

## 3.3.0

### Minor Changes

- Verify blobs on after the first request

### Patch Changes

- Fix bug with fetching users profiles

## 3.2.1

### Patch Changes

- Fix css styles on error pages

## 3.2.0

### Minor Changes

- Add dark theme to pages
- Add basic hit counter for sites

### Patch Changes

- Fix requests taking 10+ seconds when unable to find blossom servers

## 3.1.0

### Minor Changes

- Periodically sync site manifests from NOSTR_RELAYS

## 3.0.0

### Major Changes

- Rewrite again, this time manually for less bugs and better performance
- Removed support for legacy `<name>.<npub>.gateway.net` subdomains
- Removed support for resolving TXT DNS records (unused)
- Removed support for hosting an nsite as the homepage
- Added status page for debugging

## 2.1.0

### Minor Changes

- Add ETag-based conditional requests for nsite content and local static files
- Return `304 Not Modified` for matching `If-None-Match` requests without
  fetching unchanged content

## 2.0.0

### Major Changes

- Rewrite the gateway to run on Deno and Hono
- Remove support for the legacy nsite file event kind `34128`

### Minor Changes

- Improve nsite hostname resolution for root and named sites
- Update Docker runtime and docs to use the Deno-native workflow

### Patch Changes

- Harden streaming and cache limits in the Deno server
- Fix site manifest event loading

## 1.4.2

### Patch Changes

- 15a9baa: Fix BLOSSOM_PROXY and CACHE_RELAYS variables being ignored

## 1.4.1

### Patch Changes

- d18cd81: Fix checking duplicate blossom servers for blobs

## 1.4.0

### Minor Changes

- 3b0d2f8: Auto detect local blossom and nostr cache servers
- 3b0d2f8: Add BLOSSOM_PROXY env for local blossom cache

## 1.3.0

### Minor Changes

- Support new site manifest kinds `15128` and `35128`

## 1.2.0

### Minor Changes

- 97518b1: Use `applesauce-relay` for relay connections
- 49ab586: Add incremental sync for pubkeys events

### Patch Changes

- 97518b1: Bump nostr-tools

## 1.1.1

### Patch Changes

- 100ff4c: Add more debug logging to blob streaming

## 1.1.0

### Minor Changes

- d45cf57: Support range requests

### Patch Changes

- 6f8b003: Remove unused dependencies

## 1.0.1

### Patch Changes

- 1473eee: Fix returning setup page when event can't be found for pubkey

## 1.0.0

### Major Changes

- ef5262f: Remove screenshots feature
- ef5262f: Remove nginx cache invalidations

### Minor Changes

- b37664b: Cleanup DNS pubkey resolution
- 9a04f63: Add support for resolving NIP-05 names on set domains
- b2b8e01: Make blossom requests in parallel

### Patch Changes

- ef5262f: Fix race condition when streaming blob

## 0.7.0

### Minor Changes

- 023e03e: Rename package to nsite-gateway

## 0.6.1

### Patch Changes

- 3747037: Add license file

## 0.6.0

### Minor Changes

- c84396e: Replace homepage with simple welcome page
- c84396e: Add option to download another nsite as a homepage
- 2ac847f: Add colors to logging

### Patch Changes

- 5be0822: Fix serving hidden files in .well-known

## 0.5.2

### Patch Changes

- 6704516: Fix package missing build folder

## 0.5.1

### Patch Changes

- ba71f35: bump dependnecies

## 0.5.0

### Minor Changes

- db172d4: Add support for custom 404.html pages

## 0.4.0

### Minor Changes

- 7c3c9c0: Add ONION_HOST env variable

## 0.3.0

### Minor Changes

- 145f89d: Add support for ALL_PROXY env variable
- f25e240: Add screenshots for nsites

### Patch Changes

- 87fecfc: Update landing page

## 0.2.0

### Minor Changes

- b7b43cf: Bundle nginx in docker image
- b7b43cf: Add NGINX_CACHE_DIR for invalidating nginx cache
- b7b43cf: Add SUBSCRIPTION_RELAYS for listening for new events

### Patch Changes

- 48ae388: Use users relays when searching for blossom servers

## 0.1.0

### Minor Changes

- bfc1b1c: Add simple landing page
- cd09700: Initial Release
