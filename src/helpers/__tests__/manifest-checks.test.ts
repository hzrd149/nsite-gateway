import { assertEquals, assertRejects } from "jsr:@std/assert";
import { ManifestChecks } from "../manifest-checks.ts";

function setup() {
  const clock = { now: 1_000_000 };
  const checks = new ManifestChecks<string | undefined>({
    staleTime: 300_000,
    minInterval: 30_000,
    now: () => clock.now,
  });
  return { clock, checks };
}

Deno.test("an address that was never checked is stale", () => {
  const { checks } = setup();
  assertEquals(checks.isFresh("a"), false);
  assertEquals(checks.shouldCheck("a"), true);
});

Deno.test("a check stays fresh until the stale time passes", async () => {
  const { clock, checks } = setup();
  await checks.run("a", () => Promise.resolve("event"));
  assertEquals(checks.lastChecked("a"), 1_000_000);
  assertEquals(checks.shouldCheck("a"), false);

  clock.now += 299_999;
  assertEquals(checks.shouldCheck("a"), false);
  clock.now += 1;
  assertEquals(checks.shouldCheck("a"), true);
});

Deno.test("a forced check respects the minimum interval", async () => {
  const { clock, checks } = setup();
  await checks.run("a", () => Promise.resolve(undefined));
  assertEquals(checks.shouldCheck("a", true), false);
  clock.now += 30_000;
  assertEquals(checks.shouldCheck("a", true), true);
  assertEquals(checks.shouldCheck("a"), false);
});

Deno.test("concurrent checks of one address share a single run", async () => {
  const { checks } = setup();
  let calls = 0;
  let resolve!: (value: string) => void;
  const check = () => {
    calls++;
    return new Promise<string>((r) => (resolve = r));
  };

  const first = checks.run("a", check);
  const second = checks.run("a", check);
  assertEquals(checks.isChecking("a"), true);
  assertEquals(checks.shouldCheck("a", true), false);
  resolve("event");

  assertEquals(await first, "event");
  assertEquals(await second, "event");
  assertEquals(calls, 1);
  assertEquals(checks.isChecking("a"), false);
});

Deno.test("a failed check still counts as checked", async () => {
  const { checks } = setup();
  await assertRejects(() =>
    checks.run("a", () => Promise.reject(new Error("offline")))
  );
  assertEquals(checks.isFresh("a"), true);
  assertEquals(checks.isChecking("a"), false);
});

Deno.test("addresses are tracked independently", async () => {
  const { checks } = setup();
  await checks.run("a", () => Promise.resolve(undefined));
  assertEquals(checks.isFresh("a"), true);
  assertEquals(checks.isFresh("b"), false);
});
