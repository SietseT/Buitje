import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FrameStore } from "./frameStore.js";

const FILENAME_RE = /^(\d{12})\.bin\.gz$/;
// Frames used to be stored as two colorized PNGs per timestamp. Those are
// dead weight now (nothing serves them), so the startup scan deletes them;
// the poller's backfill then regenerates every frame in the new format.
const LEGACY_FILENAME_RE = /^\d{12}-(smooth|hard)\.png$/;

/**
 * Disk-backed FrameStore: one gzipped byte-encoded frame per timestamp, at
 * <framesDir>/<timestamp>.bin.gz (see knmi/encodeFrame.ts for the format).
 * An in-memory Set of timestamps tracks what's on disk without re-reading
 * file bytes on every call. Writes go to a temp file and are renamed into
 * place, so an interrupted write never leaves a truncated frame that looks
 * valid; the stray temp file doesn't match FILENAME_RE and is ignored.
 *
 * All per-request I/O (get/put/evict) is async - this is the store behind
 * the hottest endpoint in the app (GET /api/frames/:timestamp.bin), so
 * blocking the event loop on disk I/O here would stall every other in-flight
 * request. The startup directory scan below is the one exception: it runs
 * once, before the server starts accepting requests, so there's nothing for
 * a sync read to block.
 */
export function createDiskFrameStore(maxFrames: number, framesDir: string): FrameStore {
  mkdirSync(framesDir, { recursive: true });

  const index = new Set<string>();
  for (const name of readdirSync(framesDir)) {
    const match = FILENAME_RE.exec(name);
    if (match) {
      index.add(match[1]);
    } else if (LEGACY_FILENAME_RE.test(name)) {
      try {
        unlinkSync(path.join(framesDir, name));
      } catch {
        // already gone
      }
    }
  }

  function pathFor(timestamp: string): string {
    return path.join(framesDir, `${timestamp}.bin.gz`);
  }

  async function evictExcess(): Promise<void> {
    const sorted = Array.from(index).sort();
    while (sorted.length > maxFrames) {
      const oldest = sorted.shift();
      if (oldest === undefined) break;
      index.delete(oldest);
      try {
        await unlink(pathFor(oldest));
      } catch {
        // already gone; nothing to clean up
      }
    }
  }

  // Fire-and-forget: only matters if maxFrames shrank since the last run (a
  // rare config change), not worth delaying server startup for.
  evictExcess().catch((err) => console.error("[frameStore] startup eviction failed:", err));

  return {
    async put(frame) {
      const target = pathFor(frame.timestamp);
      const tmp = `${target}.tmp`;
      await writeFile(tmp, frame.data);
      await rename(tmp, target);
      index.add(frame.timestamp);
      await evictExcess();
    },
    async get(timestamp) {
      if (!index.has(timestamp)) return undefined;
      try {
        return await readFile(pathFor(timestamp));
      } catch {
        index.delete(timestamp);
        return undefined;
      }
    },
    has(timestamp) {
      return index.has(timestamp);
    },
    list() {
      return Array.from(index)
        .sort()
        .map((timestamp) => ({ timestamp }));
    },
  };
}
