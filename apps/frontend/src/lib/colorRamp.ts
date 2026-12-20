// The color ramp that actually colors the map: buildLut() below turns it into
// the lookup texture radarLayer.ts's shader colorizes each frame with. The
// backend keeps a mirror in apps/backend/src/knmi/colorize.ts (DEFAULT_STOPS)
// for the dev-only color tuner, pinned by colorize.test.ts - keep the two in
// sync if this ramp changes; there is no shared package between the apps.
//
// This module exists so the frontend has exactly ONE copy: every consumer
// (radarLayer.ts via buildLut, Legend.vue via rampGradient) imports from here
// rather than declaring its own.
export interface ColorStop {
  dbz: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

export const STOPS: readonly ColorStop[] = [
  { dbz: 5, r: 6, g: 232, b: 228, a: 200 },
  { dbz: 10, r: 9, g: 158, b: 242, a: 200 },
  { dbz: 15, r: 4, g: 0, b: 243, a: 200 },
  { dbz: 20, r: 0, g: 248, b: 6, a: 200 },
  { dbz: 25, r: 6, g: 194, b: 0, a: 200 },
  { dbz: 30, r: 0, g: 136, b: 0, a: 200 },
  { dbz: 35, r: 252, g: 246, b: 2, a: 200 },
  { dbz: 40, r: 215, g: 177, b: 0, a: 200 },
  { dbz: 45, r: 255, g: 148, b: 0, a: 200 },
  { dbz: 50, r: 240, g: 0, b: 0, a: 200 },
  { dbz: 55, r: 217, g: 0, b: 0, a: 215 },
  { dbz: 60, r: 164, g: 7, b: 16, a: 225 },
  { dbz: 65, r: 249, g: 0, b: 244, a: 235 },
  { dbz: 70, r: 136, g: 81, b: 201, a: 245 },
  { dbz: 75, r: 252, g: 252, b: 252, a: 255 },
] as const;

// Below the visible-rain floor nothing is drawn on the map, so a zero-alpha
// stop would render as the surface behind it showing through and read as
// "white = light rain" even though white is never actually shown on the map.
// Only stops that really appear (a > 0) are rendered.
export const VISIBLE_STOPS = STOPS.filter((s) => s.a > 0);

export const MIN_DBZ = VISIBLE_STOPS[0].dbz;
export const MAX_DBZ = VISIBLE_STOPS[VISIBLE_STOPS.length - 1].dbz;

const positions = VISIBLE_STOPS.map((s) => ((s.dbz - MIN_DBZ) / (MAX_DBZ - MIN_DBZ)) * 100);

function rgba(stop: ColorStop, alpha = stop.a / 255): string {
  return `rgba(${stop.r}, ${stop.g}, ${stop.b}, ${alpha.toFixed(2)})`;
}

/**
 * The legend bar's gradient.
 *
 * Smooth: one color-stop per position, blending between them as usual.
 * Hard: each color declared twice - at its band's start % and again at its
 * end % - so the gradient renders as flat plateaus with a sharp jump at each
 * threshold, matching what buildLut(false) draws on the map.
 */
export function rampGradient(smooth: boolean): string {
  if (smooth) {
    return `linear-gradient(to right, ${VISIBLE_STOPS.map(
      (s, i) => `${rgba(s)} ${positions[i].toFixed(1)}%`,
    ).join(", ")})`;
  }
  return `linear-gradient(to right, ${VISIBLE_STOPS.map((s, i) => {
    const start = positions[i].toFixed(1);
    const end = (i < VISIBLE_STOPS.length - 1 ? positions[i + 1] : 100).toFixed(1);
    return `${rgba(s)} ${start}%, ${rgba(s)} ${end}%`;
  }).join(", ")})`;
}

/**
 * Port of the backend's colorize.ts:dbzToRGBA - same smooth/hard rules, same
 * ramp - for a single dBZ value. Below the first stop is transparent.
 */
function dbzToRGBA(dbz: number, smooth: boolean): [number, number, number, number] {
  const first = STOPS[0];
  if (dbz <= first.dbz) return [first.r, first.g, first.b, 0];
  const last = STOPS[STOPS.length - 1];
  if (dbz >= last.dbz) return [last.r, last.g, last.b, last.a];

  for (let i = STOPS.length - 2; i >= 0; i--) {
    const s0 = STOPS[i];
    if (dbz < s0.dbz) continue;
    if (!smooth) return [s0.r, s0.g, s0.b, s0.a];
    const s1 = STOPS[i + 1];
    const t = (dbz - s0.dbz) / (s1.dbz - s0.dbz);
    return [
      Math.round(s0.r + (s1.r - s0.r) * t),
      Math.round(s0.g + (s1.g - s0.g) * t),
      Math.round(s0.b + (s1.b - s0.b) * t),
      Math.round(s0.a + (s1.a - s0.a) * t),
    ];
  }
  return [last.r, last.g, last.b, last.a];
}

/**
 * 256-entry RGBA lookup table indexed by a frame's encoded byte - the wire
 * format from apps/backend/src/knmi/encodeFrame.ts: 0 = no data
 * (transparent), otherwise dbz = byte / 2 - 32. Colors are premultiplied by
 * alpha, which is what the shader's blend (and its color-space bilinear
 * filtering) expects.
 */
export function buildLut(smooth: boolean): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  for (let byte = 1; byte < 256; byte++) {
    const [r, g, b, a] = dbzToRGBA(byte / 2 - 32, smooth);
    const o = byte * 4;
    lut[o] = Math.round((r * a) / 255);
    lut[o + 1] = Math.round((g * a) / 255);
    lut[o + 2] = Math.round((b * a) / 255);
    lut[o + 3] = a;
  }
  return lut;
}
