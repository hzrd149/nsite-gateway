import { assertEquals } from "jsr:@std/assert";
import { acceptedCodings, isCompressibleType } from "../content-coding.ts";

Deno.test("acceptedCodings prefers br, then gzip, for equal weights", () => {
  assertEquals(acceptedCodings("gzip, deflate, br, zstd"), ["br", "gzip"]);
  assertEquals(acceptedCodings("gzip"), ["gzip"]);
  assertEquals(acceptedCodings("x-gzip"), ["gzip"]);
  assertEquals(acceptedCodings(null), []);
  assertEquals(acceptedCodings(""), []);
  assertEquals(acceptedCodings("identity"), []);
});

Deno.test("acceptedCodings honours q-values, q=0 and the wildcard", () => {
  assertEquals(acceptedCodings("br;q=0.5, gzip;q=0.8"), ["gzip", "br"]);
  assertEquals(acceptedCodings("br;q=0, gzip"), ["gzip"]);
  assertEquals(acceptedCodings("*"), ["br", "gzip"]);
  assertEquals(acceptedCodings("*;q=0.5, gzip"), ["gzip", "br"]);
  assertEquals(acceptedCodings("*, br;q=0"), ["gzip"]);
  assertEquals(acceptedCodings("BR ; Q=1.0"), ["br"]);
  // Malformed weights refuse the coding rather than guess.
  assertEquals(acceptedCodings("br;q=2, gzip;q=abc"), []);
});

Deno.test("isCompressibleType covers web text and Wasm, not media", () => {
  for (
    const type of [
      "text/html; charset=UTF-8",
      "text/css",
      "application/javascript",
      "application/json",
      "application/wasm",
      "image/svg+xml",
      "application/manifest+json",
      "application/vnd.api+json",
    ]
  ) assertEquals(isCompressibleType(type), true, type);
  for (
    const type of [
      undefined,
      "image/png",
      "image/webp",
      "video/mp4",
      "font/woff2",
      "application/zip",
      "application/octet-stream",
    ]
  ) assertEquals(isCompressibleType(type), false, String(type));
});
