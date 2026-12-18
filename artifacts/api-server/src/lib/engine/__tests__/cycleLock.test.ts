import { describe, it, expect } from "vitest";
import { withLock } from "../cycleLock";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("withLock", () => {
  it("serializes concurrent calls for the same key — no interleave (the TOCTOU fix)", async () => {
    const log: string[] = [];
    const task = (id: string, ms: number) =>
      withLock("acct", async () => {
        log.push(`start:${id}`);
        await sleep(ms);
        log.push(`end:${id}`);
      });
    await Promise.all([task("A", 25), task("B", 5)]);
    // B is dispatched first but must wait for A's whole critical section.
    expect(log).toEqual(["start:A", "end:A", "start:B", "end:B"]);
  });

  it("runs different keys concurrently (per-account, not global)", async () => {
    const log: string[] = [];
    const task = (key: string, id: string, ms: number) =>
      withLock(key, async () => {
        await sleep(ms);
        log.push(id);
      });
    await Promise.all([task("a", "A", 25), task("b", "B", 5)]);
    expect(log).toEqual(["B", "A"]); // they overlapped; B finished first
  });

  it("keeps the chain alive after a task throws", async () => {
    await expect(withLock("z", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(withLock("z", async () => 42)).resolves.toBe(42);
  });
});
