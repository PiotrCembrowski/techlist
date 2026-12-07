import { describe, expect, it } from "vitest";
import { readCapped } from "@/modules/import-core/rehost";

const bytes = (...parts: number[][]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(new Uint8Array(p));
      c.close();
    },
  });

describe("readCapped", () => {
  it("returns the bytes, or null when the body is larger than the cap", async () => {
    expect(await readCapped(bytes([1, 2], [3]), 10)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await readCapped(bytes([1, 2], [3, 4]), 3)).toBeNull();
  });

  it("gives up on a body that stalls after the headers", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([0xff, 0xd8]));
        // …and never sends the rest.
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readCapped(stalled, 1024, 20)).rejects.toThrow(/timed out after 20 ms/);
    expect(cancelled).toBe(true);
  });
});
