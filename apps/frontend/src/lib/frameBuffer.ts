import { shallowRef } from "vue";

/**
 * Client-side cache of every timeline frame's raw bytes (one byte per pixel,
 * see apps/backend/src/knmi/encodeFrame.ts), fetched once each and then kept
 * for as long as the frame is on the timeline. This is what makes playback
 * free: radarLayer.ts uploads each frame to the GPU once, and a frame switch
 * is then just a shader uniform - no network, no image decode, no texture
 * upload on the playback path.
 *
 * Module-level (like the other shared refs) so useRadarFrames.ts can gate
 * playback on what's loaded and RadarMap.vue's layer can read the bytes,
 * without either owning the other.
 */

/** Raw bytes per timestamp. radarLayer.ts mirrors this onto the GPU. */
export const frameData = new Map<string, Uint8Array>();

/**
 * Timestamps whose bytes are in frameData. Replaced (not mutated) on every
 * change so watchers fire; playback waits on this instead of skipping ahead.
 */
export const loadedTimestamps = shallowRef<ReadonlySet<string>>(new Set());

const CONCURRENCY = 4;
const RETRY_MS = 5_000;

interface FrameRef {
  timestamp: string;
  url: string;
}

let wanted: FrameRef[] = [];
const inflight = new Set<string>();
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function publish() {
  loadedTimestamps.value = new Set(frameData.keys());
}

/**
 * Order: the newest frame first (it's what the map opens on), then oldest to
 * newest - the order playback walks them in, so a cold start can begin
 * playing while the rest of the loop is still arriving.
 */
function fetchOrder(frames: FrameRef[]): FrameRef[] {
  if (frames.length === 0) return [];
  const newest = frames[frames.length - 1];
  return [newest, ...frames.slice(0, -1)];
}

function pump() {
  for (const frame of fetchOrder(wanted)) {
    if (inflight.size >= CONCURRENCY) return;
    if (frameData.has(frame.timestamp) || inflight.has(frame.timestamp)) continue;
    inflight.add(frame.timestamp);
    load(frame).finally(() => {
      inflight.delete(frame.timestamp);
      pump();
    });
  }
}

async function load(frame: FrameRef) {
  try {
    // The server sends these pre-gzipped with Content-Encoding: gzip, so the
    // browser inflates them in its network stack, off the main thread.
    const res = await fetch(frame.url);
    if (!res.ok) throw new Error(`status ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Dropped from the timeline while in flight - don't resurrect it.
    if (!wanted.some((f) => f.timestamp === frame.timestamp)) return;
    frameData.set(frame.timestamp, bytes);
    publish();
  } catch {
    // Transient failure: try the missing frames again shortly rather than
    // waiting for the next /api/frames poll a minute from now.
    clearTimeout(retryTimer);
    retryTimer = setTimeout(pump, RETRY_MS);
  }
}

/** Called with the timeline's frame list whenever it changes. */
export function syncFrameBuffer(frames: FrameRef[]) {
  wanted = frames;
  const keep = new Set(frames.map((f) => f.timestamp));
  let evicted = false;
  for (const timestamp of frameData.keys()) {
    if (!keep.has(timestamp)) {
      frameData.delete(timestamp);
      evicted = true;
    }
  }
  if (evicted) publish();
  pump();
}
