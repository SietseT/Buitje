import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDiskFrameStore } from "./diskFrameStore.js";

function withDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "buitje-frames-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  "diskFrameStore: put/get round-trips and survives a reopen",
  withDir(async (dir) => {
    const store = createDiskFrameStore(5, dir);
    await store.put({ timestamp: "202601010000", data: Buffer.from([1, 2, 3]) });
    assert.deepEqual(await store.get("202601010000"), Buffer.from([1, 2, 3]));

    const reopened = createDiskFrameStore(5, dir);
    assert.ok(reopened.has("202601010000"));
    assert.deepEqual(await reopened.get("202601010000"), Buffer.from([1, 2, 3]));
    assert.equal(await reopened.get("202601010005"), undefined);
  }),
);

test(
  "diskFrameStore: evicts the oldest frames beyond maxFrames",
  withDir(async (dir) => {
    const store = createDiskFrameStore(2, dir);
    for (const ts of ["202601010000", "202601010005", "202601010010"]) {
      await store.put({ timestamp: ts, data: Buffer.from([0]) });
    }
    assert.deepEqual(
      store.list().map((f) => f.timestamp),
      ["202601010005", "202601010010"],
    );
    assert.deepEqual(readdirSync(dir).sort(), ["202601010005.bin.gz", "202601010010.bin.gz"]);
  }),
);

test(
  "diskFrameStore: deletes legacy colorized PNGs on startup and doesn't index them",
  withDir(async (dir) => {
    writeFileSync(path.join(dir, "202601010000-smooth.png"), "x");
    writeFileSync(path.join(dir, "202601010000-hard.png"), "x");
    writeFileSync(path.join(dir, "unrelated.txt"), "x");
    const store = createDiskFrameStore(5, dir);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(readdirSync(dir), ["unrelated.txt"]);
  }),
);
