import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import type { Bounds } from "../knmi/reproject.js";

const BOUNDS_FILE = path.join(config.paths.dataDir, "bounds.json");

export interface StoredFrame {
  timestamp: string;
  /**
   * The frame's 1-byte-per-pixel encoding (knmi/encodeFrame.ts), already
   * gzipped - compressed once at write time so the route can serve it as-is
   * with Content-Encoding: gzip instead of recompressing on every request.
   */
  data: Buffer;
}

export interface FrameStore {
  put(frame: StoredFrame): Promise<void>;
  get(timestamp: string): Promise<Buffer | undefined>;
  has(timestamp: string): boolean;
  list(): { timestamp: string }[];
}

/**
 * In-memory ring buffer, capped at maxFrames. Swappable later for a
 * disk-backed implementation (same interface) to retain more than a
 * couple of hours of history without touching callers.
 */
export function createInMemoryFrameStore(maxFrames: number): FrameStore {
  const frames = new Map<string, Buffer>();

  return {
    async put(frame) {
      frames.set(frame.timestamp, frame.data);
      const sorted = Array.from(frames.keys()).sort();
      while (sorted.length > maxFrames) frames.delete(sorted.shift()!);
    },
    async get(timestamp) {
      return frames.get(timestamp);
    },
    has(timestamp) {
      return frames.has(timestamp);
    },
    list() {
      return Array.from(frames.keys())
        .sort()
        .map((timestamp) => ({ timestamp }));
    },
  };
}

export let gridBounds: Bounds | null = null;

/**
 * Pixel dimensions of the encoded frames. The frontend needs them to
 * allocate its GPU texture before any frame arrives, and a raw byte frame
 * (unlike the PNGs it replaced) carries no header saying how wide it is.
 */
export let gridSize: { width: number; height: number } | null = null;

export function setGrid(bounds: Bounds, size: { width: number; height: number }): void {
  gridBounds = bounds;
  gridSize = size;
  mkdirSync(config.paths.dataDir, { recursive: true });
  writeFileSync(BOUNDS_FILE, JSON.stringify({ ...bounds, ...size }));
}

/**
 * Restores gridBounds persisted by a previous run, so the map overlay can
 * position itself immediately on restart instead of waiting for the next
 * newly-downloaded frame (which the poller may skip via backfill's
 * already-cached check, delaying it by up to a full poll interval).
 */
export function loadGridBounds(): void {
  try {
    const { west, south, east, north, width, height } = JSON.parse(readFileSync(BOUNDS_FILE, "utf-8"));
    gridBounds = { west, south, east, north };
    // Absent in a bounds.json written before frames were byte-encoded; the
    // next processed frame fills it in.
    gridSize = width && height ? { width, height } : null;
  } catch {
    // no persisted bounds yet
  }
}
