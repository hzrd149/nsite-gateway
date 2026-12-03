import { assertEquals, assertThrows } from "jsr:@std/assert";
import {
  parseRelaySyncConfig,
  parseRelaySyncInterval,
} from "../relay-sync-config.ts";

Deno.test("relay sync defaults bound total and progress time but retain all history", () => {
  assertEquals(parseRelaySyncConfig({}), {
    totalTimeoutMs: 120_000,
    progressTimeoutMs: 15_000,
    lookbackSeconds: 0,
  });
  assertEquals(
    parseRelaySyncConfig({
      RELAY_SYNC_TIMEOUT: " ",
      RELAY_SYNC_PROGRESS_TIMEOUT: "",
      RELAY_SYNC_LOOKBACK: "",
    }),
    parseRelaySyncConfig({}),
  );
});

Deno.test("relay sync configuration converts seconds and accepts an explicit lookback", () => {
  assertEquals(
    parseRelaySyncConfig({
      RELAY_SYNC_TIMEOUT: " 300 ",
      RELAY_SYNC_PROGRESS_TIMEOUT: "30",
      RELAY_SYNC_LOOKBACK: "7776000",
    }),
    {
      totalTimeoutMs: 300_000,
      progressTimeoutMs: 30_000,
      lookbackSeconds: 7_776_000,
    },
  );
});

Deno.test("relay sync rejects malformed, negative and overflowing configuration", () => {
  for (
    const name of [
      "RELAY_SYNC_TIMEOUT",
      "RELAY_SYNC_PROGRESS_TIMEOUT",
      "RELAY_SYNC_LOOKBACK",
    ]
  ) {
    for (
      const value of [
        "-1",
        "NaN",
        "Infinity",
        "15s",
        "1.5",
        "1e3",
        "9007199254740992",
      ]
    ) {
      assertThrows(() => parseRelaySyncConfig({ [name]: value }), Error, name);
    }
  }
  for (const name of ["RELAY_SYNC_TIMEOUT", "RELAY_SYNC_PROGRESS_TIMEOUT"]) {
    for (const value of ["0", "2147484"]) {
      assertThrows(() => parseRelaySyncConfig({ [name]: value }), Error, name);
    }
  }
  assertEquals(
    parseRelaySyncConfig({ RELAY_SYNC_LOOKBACK: "0" }).lookbackSeconds,
    0,
  );
});

Deno.test("relay sync interval reads RELAY_SYNC_INTERVAL and keeps the 600s default", () => {
  assertEquals(parseRelaySyncInterval({}), {
    interval: 600,
    warning: undefined,
  });
  assertEquals(parseRelaySyncInterval({ RELAY_SYNC_INTERVAL: "120" }), {
    interval: 120,
    warning: undefined,
  });
  assertEquals(parseRelaySyncInterval({ RELAY_SYNC_INTERVAL: " live " }), {
    interval: "live",
    warning: undefined,
  });
  // Invalid values fall back to the default, as before the rename.
  assertEquals(
    parseRelaySyncInterval({ RELAY_SYNC_INTERVAL: "0" }).interval,
    600,
  );
  assertEquals(
    parseRelaySyncInterval({ RELAY_SYNC_INTERVAL: "abc" }).interval,
    600,
  );
});

Deno.test("relay sync interval still accepts the deprecated RLEAY_SYNC_INTERVAL", () => {
  const legacy = parseRelaySyncInterval({ RLEAY_SYNC_INTERVAL: "live" });
  assertEquals(legacy.interval, "live");
  assertEquals(
    legacy.warning?.includes("rename it to RELAY_SYNC_INTERVAL"),
    true,
  );
  const both = parseRelaySyncInterval({
    RELAY_SYNC_INTERVAL: "300",
    RLEAY_SYNC_INTERVAL: "live",
  });
  assertEquals(both.interval, 300);
  assertEquals(both.warning?.includes("using RELAY_SYNC_INTERVAL"), true);
  // An empty new name does not hide a configured legacy one.
  assertEquals(
    parseRelaySyncInterval({
      RELAY_SYNC_INTERVAL: "",
      RLEAY_SYNC_INTERVAL: "90",
    })
      .interval,
    90,
  );
});
