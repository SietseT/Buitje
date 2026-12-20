import type { RadarCalibration } from "./parseRadar.js";
import type { RemapGrid } from "./reproject.js";
import { DEFAULT_STOPS } from "./colorize.js";

/**
 * Wire format for a radar frame: one byte per target-grid pixel (row-major,
 * remap.width x remap.height, rows spaced in Web Mercator y exactly like the
 * old PNGs - see reproject.ts:latAtRowFraction). The frontend uploads these
 * bytes straight into a GPU texture and colorizes them in a shader
 * (apps/frontend/src/lib/radarLayer.ts), so the color ramp - including the
 * smooth/hard choice - is applied client-side.
 *
 * Fixed, calibration-independent encoding, so the frontend never needs a
 * frame's calibration:
 *   0      = no data (outside the source grid, missingData, outOfImage)
 *   1..255 = dbz = byte / 2 - 32
 * That is KNMI's own `GEO = 0.5 * PV - 32` calibration, so it is lossless for
 * it; any other calibration gets quantized to 0.5 dBZ and clamped.
 *
 * Values at or below the color ramp's visible floor (its first stop, which
 * the ramp draws fully transparent) are also sent as 0. They'd never show,
 * and that sub-floor clutter is ~75% of a frame's compressed size - zeroing
 * it takes a typical frame from ~57 KB to ~15 KB gzipped. The flip side: if
 * the frontend ramp (apps/frontend/src/lib/colorRamp.ts) ever starts drawing
 * below its current first stop, DEFAULT_STOPS' first stop has to move down
 * with it, or those values never reach the browser.
 */
export const VISIBLE_FLOOR_DBZ = DEFAULT_STOPS[0].dbz;

export const DBZ_OFFSET = 32;
export const DBZ_SCALE = 2;

export function dbzToByte(dbz: number): number {
  return Math.min(255, Math.max(1, Math.round((dbz + DBZ_OFFSET) * DBZ_SCALE)));
}

export function byteToDbz(byte: number): number {
  return byte / DBZ_SCALE - DBZ_OFFSET;
}

export function encodeFrame(
  pixels: Uint8Array,
  calibration: RadarCalibration,
  remap: RemapGrid,
  floorDbz: number = VISIBLE_FLOOR_DBZ,
): Uint8Array {
  // Same trick as colorize.ts's buildColorLut: the byte is a function of the
  // single-byte pv alone, so compute it 256 times instead of per pixel.
  const lut = new Uint8Array(256);
  for (let pv = 0; pv < 256; pv++) {
    const dbz = calibration.a * pv + calibration.b;
    const noData = pv === calibration.missingData || pv === calibration.outOfImage;
    lut[pv] = noData || dbz <= floorDbz ? 0 : dbzToByte(dbz);
  }

  const { sourceIndex } = remap;
  const out = new Uint8Array(sourceIndex.length);
  for (let i = 0; i < sourceIndex.length; i++) {
    const srcIdx = sourceIndex[i];
    out[i] = srcIdx < 0 ? 0 : lut[pixels[srcIdx]];
  }
  return out;
}
