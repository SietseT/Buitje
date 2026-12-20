import type { FastifyInstance } from "fastify";
import type { FrameStore } from "../cache/frameStore.js";
import { gridBounds, gridSize } from "../cache/frameStore.js";

export function registerFrameRoutes(app: FastifyInstance, store: FrameStore): void {
  app.get("/api/frames", async (_req, reply) => {
    // Polled every 60s (useRadarFrames.ts); a short max-age just dedupes
    // near-simultaneous fetches (multiple tabs, remounts) without risking a
    // newly-arrived frame being hidden behind a stale cached response.
    reply.header("Cache-Control", "public, max-age=30");
    return store.list().map(({ timestamp }) => ({
      timestamp,
      url: `/api/frames/${timestamp}.bin`,
    }));
  });

  app.get("/api/frames/bounds", async (_req, reply) => {
    if (!gridBounds || !gridSize) {
      return reply.status(503).send({ error: "No frames processed yet" });
    }
    // Fixed KNMI grid geometry, fetched once per session — safe to cache long.
    reply.header("Cache-Control", "public, max-age=86400");
    return { ...gridBounds, ...gridSize };
  });

  // One byte per pixel (knmi/encodeFrame.ts), stored pre-gzipped. Served
  // with Content-Encoding: gzip so the browser inflates it natively, off the
  // main thread; every browser accepts gzip, so there's no negotiation.
  app.get("/api/frames/:timestamp(^\\d{12}$).bin", async (req, reply) => {
    const { timestamp } = req.params as { timestamp: string };
    const data = await store.get(timestamp);
    if (!data) {
      return reply.status(404).send({ error: "Frame not found" });
    }
    reply.header("Content-Type", "application/octet-stream");
    reply.header("Content-Encoding", "gzip");
    // A timestamp's frame never changes once generated, and the frontend
    // keeps every frame of the ~2h timeline resident on the GPU. 3h covers
    // that window plus margin, so a long session never re-downloads a frame;
    // anything older has been evicted server-side anyway.
    reply.header("Cache-Control", "public, max-age=10800, immutable");
    return reply.send(data);
  });
}
