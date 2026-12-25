import { assertEquals, assertRejects } from "jsr:@std/assert";
import { settleWithGrace } from "../settle-with-grace.ts";

Deno.test("settleWithGrace waits for every lookup until one finds something", async () => {
  const never = new Promise<undefined>(() => {});
  const miss = Promise.resolve(undefined);

  // The other lookup is given up on shortly after the first hit
  assertEquals(await settleWithGrace([Promise.resolve("a"), never], 5), [
    "a",
    undefined,
  ]);
  // A miss does not start the clock
  const late = Promise.withResolvers<string>();
  const waiting = settleWithGrace<string>([miss, late.promise], 0);
  assertEquals(
    await Promise.race([
      waiting,
      new Promise((resolve) => setTimeout(() => resolve("pending"), 20)),
    ]),
    "pending",
  );
  late.resolve("b");
  assertEquals(await waiting, [undefined, "b"]);
  assertEquals(await settleWithGrace([miss, miss], 0), [undefined, undefined]);
});

Deno.test("settleWithGrace rejects only when every lookup failed", async () => {
  const fail = () => Promise.reject(new Error("offline"));
  assertEquals(await settleWithGrace([fail(), Promise.resolve("a")], 5), [
    undefined,
    "a",
  ]);
  assertEquals(
    await settleWithGrace([fail(), Promise.resolve(undefined)], 5),
    [undefined, undefined],
  );
  await assertRejects(
    () => settleWithGrace([fail(), fail()], 5),
    Error,
    "offline",
  );
});
