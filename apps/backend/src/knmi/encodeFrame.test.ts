import { test } from "node:test";
import assert from "node:assert/strict";
import { byteToDbz, dbzToByte, encodeFrame } from "./encodeFrame.js";
import type { RemapGrid } from "./reproject.js";

// Pins the wire format apps/frontend/src/lib/colorRamp.ts:buildLut decodes
// (dbz = byte / 2 - 32, 0 = transparent). Changing it means changing that
// decoder in the same commit.

const KNMI_CALIBRATION = { a: 0.5, b: -32, missingData: 255, outOfImage: 254 };

test("dbzToByte/byteToDbz: round-trips every color-ramp breakpoint exactly", () => {
  for (let dbz = 5; dbz <= 75; dbz += 5) {
    assert.equal(byteToDbz(dbzToByte(dbz)), dbz);
  }
});

test("dbzToByte: clamps into 1..255 so 0 stays reserved for no-data", () => {
  assert.equal(dbzToByte(-100), 1);
  assert.equal(dbzToByte(-32), 1);
  assert.equal(dbzToByte(200), 255);
});

test("encodeFrame: KNMI calibration is lossless above the floor (byte = pv)", () => {
  const pixels = new Uint8Array([75, 76, 100, 200]);
  const remap: RemapGrid = {
    width: 4,
    height: 1,
    bounds: { west: 0, south: 0, east: 1, north: 1 },
    sourceIndex: Int32Array.from([0, 1, 2, 3]),
  };
  assert.deepEqual(Array.from(encodeFrame(pixels, KNMI_CALIBRATION, remap)), [75, 76, 100, 200]);
});

test("encodeFrame: at or below the ramp's visible floor (5 dBZ = pv 74) encodes to 0", () => {
  const pixels = new Uint8Array([0, 10, 74, 75]);
  const remap: RemapGrid = {
    width: 4,
    height: 1,
    bounds: { west: 0, south: 0, east: 1, north: 1 },
    sourceIndex: Int32Array.from([0, 1, 2, 3]),
  };
  assert.deepEqual(Array.from(encodeFrame(pixels, KNMI_CALIBRATION, remap)), [0, 0, 0, 75]);
});

test("encodeFrame: out-of-grid, missingData and outOfImage all encode to 0", () => {
  const pixels = new Uint8Array([255, 254, 100]);
  const remap: RemapGrid = {
    width: 4,
    height: 1,
    bounds: { west: 0, south: 0, east: 1, north: 1 },
    sourceIndex: Int32Array.from([0, 1, -1, 2]),
  };
  assert.deepEqual(Array.from(encodeFrame(pixels, KNMI_CALIBRATION, remap)), [0, 0, 0, 100]);
});

test("encodeFrame: follows the remap, not source order", () => {
  const pixels = new Uint8Array([120, 130]);
  const remap: RemapGrid = {
    width: 3,
    height: 1,
    bounds: { west: 0, south: 0, east: 1, north: 1 },
    sourceIndex: Int32Array.from([1, 0, 1]),
  };
  assert.deepEqual(Array.from(encodeFrame(pixels, KNMI_CALIBRATION, remap)), [130, 120, 130]);
});
