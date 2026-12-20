import type { FastifyInstance } from "fastify";
import type { LightningStore } from "../cache/lightningStore.js";

export function registerLightningRoutes(app: FastifyInstance, store: LightningStore): void {
  // Every retained strike (the store's age window already matches the radar
  // timeline, see config.lightning.retentionMs) in one response. The frontend
  // picks each frame's 5-minute bucket client-side with a layer filter, so
  // scrubbing and playback cost no requests at all - previously this was one
  // fetch per frame, which at 2x playback meant a request every 75ms.
  app.get("/api/lightning", async (_req, reply) => {
    // Refetched alongside every /api/frames poll; same short cache, same
    // reason (dedupes tabs/remounts without hiding fresh strikes).
    reply.header("Cache-Control", "public, max-age=30");
    return {
      strikes: store.all().map(({ lat, lon, timeMs }) => ({ lat, lon, timeMs })),
    };
  });
}
