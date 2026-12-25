// Explicit integration suite: uses isolated in-memory KV and stats databases and mocked HTTP.
// Run with `deno task test:blob-cache`.
import { assertEquals, assertRejects } from "jsr:@std/assert";
import { Hono } from "@hono/hono";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import { PrivateKeySigner } from "applesauce-signers";
import { createHash } from "node:crypto";
import { from, merge, Subject } from "rxjs";
import {
  type BlobObservation,
  newBlobObservation,
  requestLog,
  type RequestLogEnv,
} from "../../helpers/request-log.ts";

// Configure before importing the services; never open the operator's cache.
Deno.env.set("CACHE_PATH", ":memory:");
Deno.env.set("STATS_PATH", ":memory:");
Deno.env.set("CACHE_RELAYS", "wss://cache.example");
Deno.env.set("NOSTR_RELAYS", "wss://relay.example.com");
Deno.env.set("BLOSSOM_PROXY", "https://proxy.example/");
const directory = await Deno.makeTempDir();
Deno.env.set("BLOB_CACHE_DIR", directory);
Deno.env.set("BLOB_CACHE_FILLS", "1");
Deno.env.set("BLOB_CACHE_PENDING", "1");
Deno.env.set("BLOB_CACHE_WAITERS", "2");
const { cache, ...cached } = await import("../cache.ts");
const {
  findBlobURLs,
  streamBlob,
  markBadBlobSource,
  isBadBlobSource,
  verifiedBlobCache,
} = await import("../blossom.ts");

const alice = "a".repeat(64);
const bob = "b".repeat(64);
const hash = createHash("sha256").update("fixture").digest("hex");
const aliceURL = `https://alice.example/${hash}`;
const bobURL = `https://bob.example/${hash}`;
const proxy = "https://proxy.example/";

async function resetCache() {
  for await (const entry of cache.list({ prefix: [] })) {
    await cache.delete(entry.key);
  }
}

Deno.test("blob source caches isolate publishers", async (t) => {
  try {
    await t.step("legacy global entries are ignored", async () => {
      await cache.set(["blob-server", hash], aliceURL);
      await cache.set(["blob-servers", hash], [aliceURL]);
      await cache.set(["blob-source-bad", hash, bobURL], { reason: "legacy" });
      assertEquals(await cached.getBlobServer(bob, hash), null);
      assertEquals(await cached.getBlobServers(bob, hash), null);
      assertEquals(await isBadBlobSource(bob, hash, bobURL), false);
      assertEquals(
        await findBlobURLs(hash, ["https://bob.example"], { pubkey: bob }),
        [bobURL],
      );
    });

    await t.step(
      "proxy hints are isolated and same-publisher discovery is reused",
      async () => {
        await resetCache();
        const a = await findBlobURLs(hash, ["https://alice.example"], {
          pubkey: alice,
          blossomProxy: proxy,
        });
        const b = await findBlobURLs(hash, ["https://bob.example"], {
          pubkey: bob,
          blossomProxy: proxy,
        });
        assertEquals(new URL(a[0]).searchParams.get("as"), alice);
        assertEquals(new URL(a[0]).searchParams.getAll("xs"), [
          "alice.example",
        ]);
        assertEquals(new URL(b[0]).searchParams.get("as"), bob);
        assertEquals(new URL(b[0]).searchParams.getAll("xs"), ["bob.example"]);
        assertEquals(a[1], aliceURL);
        assertEquals(b[1], bobURL);
        assertEquals(
          await findBlobURLs(hash, ["https://changed.example"], {
            pubkey: alice,
          }),
          a,
        );
      },
    );

    await t.step(
      "streaming ignores another publisher's preferred source and reuses its own",
      async () => {
        await resetCache();
        await cached.setBlobServer(alice, hash, aliceURL);
        const requests: string[] = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (input) => {
          requests.push(String(input));
          return Promise.resolve(new Response("fixture", { status: 200 }));
        };
        try {
          await streamBlob(hash, ["https://bob.example"], {
            pubkey: bob,
            method: "HEAD",
          });
          assertEquals(requests, [bobURL]);
          // Wait for prior KV operations before checking the asynchronous write.
          assertEquals(await cached.getBlobServer(bob, hash), bobURL);
          await cached.clearBlobServers(bob, hash);
          await streamBlob(hash, ["https://changed.example"], {
            pubkey: bob,
            method: "HEAD",
          });
          // Verified bytes are now reusable globally without any upstream call.
          assertEquals(requests, [bobURL]);
          assertEquals(await cached.getBlobServer(alice, hash), aliceURL);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    );

    await t.step(
      "failed fetches clear only the requesting publisher's preferred source",
      async () => {
        await resetCache();
        const hash = "c".repeat(64);
        await cached.setBlobServer(alice, hash, aliceURL);
        await cached.setBlobServer(bob, hash, bobURL);
        const originalFetch = globalThis.fetch;
        globalThis.fetch = () =>
          Promise.resolve(new Response(null, { status: 503 }));
        try {
          assertEquals(
            await streamBlob(hash, ["https://bob.example"], {
              pubkey: bob,
              method: "HEAD",
            }),
            undefined,
          );
          assertEquals(await cached.getBlobServer(bob, hash), null);
          assertEquals(await cached.getBlobServer(alice, hash), aliceURL);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    );

    await t.step(
      "bad-source invalidation and recovery stay publisher scoped",
      async () => {
        await resetCache();
        // Even when both publishers use the very same URL, invalidation is scoped.
        for (const pubkey of [alice, bob]) {
          await cached.setBlobServer(pubkey, hash, aliceURL);
          await cached.setBlobServers(pubkey, hash, [aliceURL]);
        }
        await markBadBlobSource(alice, hash, aliceURL);
        assertEquals(await cached.getBlobServer(alice, hash), null);
        assertEquals(await cached.getBlobServers(alice, hash), null);
        assertEquals(await isBadBlobSource(alice, hash, aliceURL), true);
        assertEquals(await cached.getBlobServer(bob, hash), aliceURL);
        assertEquals(await cached.getBlobServers(bob, hash), [aliceURL]);
        assertEquals(await isBadBlobSource(bob, hash, aliceURL), false);
        assertEquals(
          await findBlobURLs(hash, ["https://alice.example"], {
            pubkey: alice,
          }),
          [],
        );
        await cached.setBadBlobSource(bob, hash, aliceURL, "hash_mismatch");
        await cached.clearBadBlobSource(alice, hash, aliceURL);
        assertEquals(await isBadBlobSource(alice, hash, aliceURL), false);
        assertEquals(await isBadBlobSource(bob, hash, aliceURL), true);
      },
    );

    await t.step(
      "first visits don't wait for the timeout or for relays that are down",
      async () => {
        const {
          eventStore,
          getManifest,
          getUserBlossomServers,
          getUserOutboxes,
          pool,
        } = await import("../nostr.ts");
        const now = Math.floor(Date.now() / 1000);
        const outbox = "wss://outbox.example.com/";
        const down = "wss://down.example.com/";
        const isDown = new Set([down]);
        /** Events on the publisher's own relay, and on the default relays */
        const onOutbox: NostrEvent[] = [];
        const onDefaults: NostrEvent[] = [];
        /** Ends the requests to relays that never answered */
        const release = new Subject<never>();

        const publisher = async () => {
          const signer = new PrivateKeySigner();
          const sign = (kind: number, tags: string[][], created_at = now) =>
            signer.signEvent({ kind, created_at, content: "", tags });
          return { pubkey: await signer.getPublicKey(), sign };
        };
        const quickly = async <T>(lookup: Promise<T>): Promise<T> => {
          const started = performance.now();
          const result = await lookup;
          assertEquals(performance.now() - started < 5_000, true, "too slow");
          return result;
        };

        const originalRequest = pool.request;
        pool.request = ((relays: string[], filters: Filter[]) =>
          merge(...relays.map((relay) =>
            isDown.has(relay) ? release : from(
              (relay === outbox ? onOutbox : onDefaults).filter((event) =>
                filters.some((filter) =>
                  filter.ids?.includes(event.id) ||
                  filter.kinds?.includes(event.kind) &&
                    filter.authors?.includes(event.pubkey)
                )
              ),
            )
          ))) as unknown as typeof pool.request;

        try {
          await Promise.all([
            // Lists that nobody published
            (async () => {
              const { pubkey } = await publisher();
              assertEquals(
                await quickly(getUserOutboxes(pubkey, 10_000)),
                undefined,
              );
            })(),
            // Snapshots look up servers without knowing the relay list yet
            (async () => {
              const { pubkey, sign } = await publisher();
              onDefaults.push(await sign(10002, [["r", outbox]]));
              onOutbox.push(
                await sign(10063, [["server", "https://files.example"]]),
              );
              assertEquals(
                await quickly(getUserBlossomServers(pubkey, 10_000)),
                ["https://files.example/"],
              );
            })(),
            // A list that is already stored is still checked for a newer one
            (async () => {
              const { pubkey, sign } = await publisher();
              eventStore.add(
                await sign(
                  10063,
                  [["server", "https://old.example"]],
                  now - 60,
                ),
              );
              onDefaults.push(
                await sign(10063, [["server", "https://new.example"]]),
              );
              assertEquals(
                await quickly(getUserBlossomServers(pubkey, 10_000)),
                ["https://new.example/"],
              );
            })(),
          ]);

          // The publisher's only relay is down, but the default ones answer
          const { pubkey, sign } = await publisher();
          const site = await sign(35128, [["d", "blog"]]);
          onDefaults.push(
            site,
            await sign(10002, [["r", down]]),
            await sign(10063, [["server", "https://files.example"]]),
          );
          const address = { pubkey, kind: 35128, identifier: "blog" };
          assertEquals(
            (await quickly(
              getManifest({ type: "replaceable", ...address }, 10_000),
            ))?.id,
            site.id,
          );
          assertEquals(
            await quickly(getUserBlossomServers(pubkey, 10_000)),
            ["https://files.example/"],
          );

          // One default relay is down too
          isDown.add("wss://relay.example.com/");
          const snapshot = await sign(5128, []);
          onDefaults.push(snapshot);
          assertEquals(
            (await quickly(
              getManifest({ type: "snapshot", id: snapshot.id }, 10_000),
            ))?.id,
            snapshot.id,
          );

          // The timeout still applies when nothing is found
          const started = performance.now();
          assertEquals(
            await getUserOutboxes((await publisher()).pubkey, 1_000),
            undefined,
          );
          assertEquals(performance.now() - started < 2_000, true);
        } finally {
          release.complete();
          pool.request = originalRequest;
        }
      },
    );

    await t.step(
      "snapshot routes use the manifest publisher for sources and proxy hints",
      async () => {
        await resetCache();
        const { eventStore, getUserBlossomServers } = await import(
          "../nostr.ts"
        );
        const { handleSiteRequest } = await import("../../routes/site.tsx");
        const signer = new PrivateKeySigner();
        const hash = createHash("sha256").update("snapshot").digest("hex");
        const manifest = await signer.signEvent({
          kind: 5128,
          created_at: Math.floor(Date.now() / 1000),
          content: "",
          tags: [["path", "/file.txt", hash], ["path", "/404.html", hash], [
            "server",
            "https://snapshot.example",
          ]],
        });
        eventStore.add(manifest);
        // Prime the list's freshness without opening relay connections.
        await getUserBlossomServers(manifest.pubkey, 1);
        await cached.setBlobServer(alice, hash, aliceURL);
        const requests: string[] = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (input) => {
          requests.push(String(input));
          return Promise.resolve(new Response("snapshot", { status: 200 }));
        };
        try {
          const observations: BlobObservation[] = [];
          const app = new Hono<RequestLogEnv>();
          app.use(requestLog);
          app.use(async (c, next) => {
            await next();
            observations.push({ ...c.get("blobObservation") });
          });
          app.all(
            "*",
            (c) =>
              handleSiteRequest(c, { type: "snapshot", id: manifest.id }),
          );
          const response = await app.request(
            "https://gateway.example/file.txt",
            { method: "HEAD" },
          );
          assertEquals(response.status, 200);
          assertEquals(requests.length, 1);
          assertEquals(observations[0].cache, "miss");
          assertEquals(observations[0].verification, "incremental-sha256");
          assertEquals(observations[0].verified, true);
          const url = new URL(requests[0]);
          assertEquals(url.origin, "https://proxy.example");
          assertEquals(url.searchParams.get("as"), manifest.pubkey);
          assertEquals(url.searchParams.getAll("xs"), ["snapshot.example"]);
          assertEquals(
            await cached.getBlobServer(manifest.pubkey, hash),
            requests[0],
          );
          assertEquals(await cached.getBlobServer(alice, hash), aliceURL);
          const range = await app.request("https://gateway.example/file.txt", {
            headers: { range: "bytes=0-3" },
          });
          assertEquals(range.status, 206);
          assertEquals(await range.text(), "snap");
          const conditional = await app.request(
            "https://gateway.example/file.txt",
            {
              headers: { "if-none-match": `"${hash}"` },
            },
          );
          assertEquals(conditional.status, 304);
          const custom404 = await app.request(
            "https://gateway.example/missing",
            {
              headers: { range: "bytes=0-3", "if-none-match": `"${hash}"` },
            },
          );
          assertEquals(custom404.status, 404);
          assertEquals(await custom404.text(), "snapshot");
          assertEquals(requests.length, 1);
          assertEquals(observations.slice(1).map((item) => item.cache), [
            "hit",
            "hit",
            "hit",
          ]);
          assertEquals(
            observations.slice(1).map((item) => item.verification_ms),
            [0, 0, 0],
          );
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    );
    await t.step(
      "cancelled hint continuation cannot clear newer source state",
      async () => {
        await resetCache();
        await cached.setBlobServer(alice, hash, aliceURL);
        await cached.setBlobServers(alice, hash, [aliceURL]);
        const originalSet = cache.set.bind(cache);
        let release!: () => void;
        const held = new Promise<void>((resolve) => release = resolve);
        cache.set = async (...args: Parameters<typeof cache.set>) => {
          await held;
          return originalSet(...args);
        };
        const abort = new AbortController();
        const pending = markBadBlobSource(
          alice,
          hash,
          aliceURL,
          "hash_mismatch",
          abort.signal,
        );
        try {
          abort.abort();
          release();
          await assertRejects(() => pending);
          // The already-submitted write may finish; subsequent invalidations must not.
          assertEquals(await cached.getBlobServer(alice, hash), aliceURL);
          assertEquals(await cached.getBlobServers(alice, hash), [aliceURL]);
        } finally {
          release();
          cache.set = originalSet;
          await pending.catch(() => {});
        }
      },
    );
    await t.step(
      "admission exhaustion returns explicit retryable 503",
      async () => {
        const originalFetch = globalThis.fetch;
        let started!: () => void;
        const began = new Promise<void>((resolve) => started = resolve);
        globalThis.fetch = (_input, init) => {
          started();
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          });
        };
        const a = new AbortController();
        const b = new AbortController();
        const requests: Promise<unknown>[] = [];
        try {
          requests.push(
            streamBlob("d".repeat(64), ["https://fixture.example"], {
              pubkey: alice,
              signal: a.signal,
            }),
          );
          await began;
          requests.push(
            streamBlob("e".repeat(64), ["https://fixture.example"], {
              pubkey: alice,
              signal: b.signal,
            }),
          );
          const observation = newBlobObservation();
          const response = await streamBlob("f".repeat(64), [
            "https://fixture.example",
          ], {
            pubkey: alice,
            observation,
          });
          assertEquals(response?.status, 503);
          assertEquals(observation, {
            cache: "miss",
            verification: "none",
            verification_ms: 0,
            cache_wait_ms: 0,
            verified: false,
          });
          assertEquals(response?.headers.get("retry-after"), "5");
          assertEquals(response?.headers.get("cache-control"), "no-store");
          await response?.body?.cancel();
        } finally {
          a.abort();
          b.abort();
          await Promise.allSettled(requests);
          globalThis.fetch = originalFetch;
        }
      },
    );
  } finally {
    await verifiedBlobCache.close();
    await Deno.remove(directory, { recursive: true });
    cache.close();
  }
});
