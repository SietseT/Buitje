import { MercatorCoordinate } from "maplibre-gl";
import type * as maplibregl from "maplibre-gl";
import { buildLut } from "@/lib/colorRamp";

export interface RadarGrid {
  west: number;
  south: number;
  east: number;
  north: number;
  width: number;
  height: number;
}

/**
 * The radar overlay as a MapLibre custom WebGL layer.
 *
 * Every frame on the timeline lives on the GPU at once, as one layer of an
 * R8UI texture array holding the raw encoded bytes (apps/backend/src/knmi/
 * encodeFrame.ts: 0 = no data, else dbz = byte / 2 - 32). The fragment shader
 * colorizes them through a 256-entry lookup texture built from colorRamp.ts.
 * So switching frames is a uniform change, and switching smooth/hard is a
 * 1 KB LUT upload - neither touches the network or decodes an image.
 *
 * This replaced a MapLibre `image` source fed one PNG URL per frame. That
 * path fetched, decoded (twice) and uploaded a full RGBA image on every
 * playback tick, and `updateImage({url})` aborts any load still in flight -
 * so on big frames or slow devices, frames that took longer than one tick
 * were silently never shown.
 *
 * Geometry: a single quad pinned to the grid's four corners in Web Mercator
 * space, textured linearly - exactly what the image source did, which is why
 * the backend still spaces the grid's rows evenly in Mercator y (see
 * reproject.ts:latAtRowFraction). Mercator projection only; a globe
 * projection would need a subdivided mesh.
 *
 * GL resources are created lazily inside render() from `frameData` (the
 * CPU-side byte cache, frameBuffer.ts), and dropped in onRemove(). That way a
 * theme swap's setStyle({diff:false}), which removes every custom layer,
 * just re-uploads everything from the CPU copy when the layer is re-added.
 */
export class RadarLayer implements maplibregl.CustomLayerInterface {
  readonly type = "custom" as const;
  readonly renderingMode = "2d" as const;

  private map: maplibregl.Map | null = null;
  private grid: RadarGrid | null = null;
  private smooth = true;
  private requested: string | null = null;
  private displayed: string | null = null;

  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private framesTex: WebGLTexture | null = null;
  private lutTex: WebGLTexture | null = null;
  private capacity = 0;
  private lutDirty = true;
  private geometryDirty = true;
  /** timestamp -> texture-array layer, for frames currently on the GPU */
  private slots = new Map<string, number>();
  private uniforms: Record<string, WebGLUniformLocation | null> = {};

  readonly id: string;
  private readonly frameData: ReadonlyMap<string, Uint8Array>;
  private readonly opacity: number;

  constructor(id: string, frameData: ReadonlyMap<string, Uint8Array>, opacity: number) {
    this.id = id;
    this.frameData = frameData;
    this.opacity = opacity;
  }

  setGrid(grid: RadarGrid) {
    const sizeChanged = grid.width !== this.grid?.width || grid.height !== this.grid?.height;
    this.grid = grid;
    this.geometryDirty = true;
    // Texture dimensions are fixed at allocation; reallocate on the next render.
    if (sizeChanged) this.dropFrameTexture();
    this.map?.triggerRepaint();
  }

  setSmooth(smooth: boolean) {
    if (smooth === this.smooth) return;
    this.smooth = smooth;
    this.lutDirty = true;
    this.map?.triggerRepaint();
  }

  /**
   * Show this frame. If its bytes haven't arrived yet, the previously shown
   * frame stays up until they do, rather than the overlay blinking out.
   */
  show(timestamp: string | null) {
    this.requested = timestamp;
    this.map?.triggerRepaint();
  }

  /** Call when frameData changed, so new frames get uploaded / evicted ones freed. */
  dataChanged() {
    this.map?.triggerRepaint();
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext) {
    this.map = map;
    this.gl = gl;
    this.program = createProgram(gl);
    for (const name of ["u_matrix", "u_frames", "u_lut", "u_size", "u_layerA", "u_layerB", "u_mix", "u_opacity"]) {
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    }

    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    // Per vertex: mercator x, y, then texture u, v.
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);

    this.lutTex = gl.createTexture();
    this.lutDirty = true;
    this.geometryDirty = true;
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext) {
    this.dropFrameTexture();
    gl.deleteTexture(this.lutTex);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
    this.lutTex = this.vbo = this.vao = this.program = null;
    this.gl = null;
    this.map = null;
  }

  render(gl: WebGL2RenderingContext, options: maplibregl.CustomRenderMethodInput) {
    const grid = this.grid;
    if (!grid || !this.program) return;

    if (this.geometryDirty) this.uploadGeometry(gl, grid);
    if (this.lutDirty) this.uploadLut(gl);
    this.syncFrames(gl, grid);

    if (this.requested !== null && this.slots.has(this.requested)) {
      this.displayed = this.requested;
    }
    const layer = this.displayed !== null ? this.slots.get(this.displayed) : undefined;
    if (layer === undefined) return;

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uniforms.u_matrix, false, options.defaultProjectionData.mainMatrix);
    gl.uniform2i(this.uniforms.u_size, grid.width, grid.height);
    // u_layerB/u_mix exist so a crossfade between consecutive frames can be
    // added later without touching the shader; today they always hard-cut.
    gl.uniform1i(this.uniforms.u_layerA, layer);
    gl.uniform1i(this.uniforms.u_layerB, layer);
    gl.uniform1f(this.uniforms.u_mix, 0);
    gl.uniform1f(this.uniforms.u_opacity, this.opacity);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.framesTex);
    gl.uniform1i(this.uniforms.u_frames, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.uniform1i(this.uniforms.u_lut, 1);

    // Shader output is premultiplied alpha, like every MapLibre layer.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    // MapLibre marks its own GL state cache dirty after a custom layer, so
    // nothing else needs restoring here.
  }

  private uploadGeometry(gl: WebGL2RenderingContext, grid: RadarGrid) {
    const nw = MercatorCoordinate.fromLngLat([grid.west, grid.north]);
    const ne = MercatorCoordinate.fromLngLat([grid.east, grid.north]);
    const sw = MercatorCoordinate.fromLngLat([grid.west, grid.south]);
    const se = MercatorCoordinate.fromLngLat([grid.east, grid.south]);
    // Texture row 0 is the grid's northernmost row (v = 0).
    const vertices = new Float32Array([
      nw.x, nw.y, 0, 0,
      ne.x, ne.y, 1, 0,
      sw.x, sw.y, 0, 1,
      se.x, se.y, 1, 1,
    ]);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    this.geometryDirty = false;
  }

  private uploadLut(gl: WebGL2RenderingContext) {
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, buildLut(this.smooth));
    setNearest(gl, gl.TEXTURE_2D);
    this.lutDirty = false;
  }

  /** Mirror frameData onto the GPU: free evicted frames' slots, upload new ones. */
  private syncFrames(gl: WebGL2RenderingContext, grid: RadarGrid) {
    for (const timestamp of this.slots.keys()) {
      if (!this.frameData.has(timestamp)) this.slots.delete(timestamp);
    }
    if (this.displayed !== null && !this.slots.has(this.displayed)) this.displayed = null;

    const expected = grid.width * grid.height;
    const pending = [...this.frameData.entries()].filter(
      ([timestamp, bytes]) => !this.slots.has(timestamp) && bytes.length === expected,
    );
    if (pending.length === 0) return;

    if (this.slots.size + pending.length > this.capacity) {
      // Grow (or first allocate) the array, then re-upload everything into it.
      this.dropFrameTexture();
      this.allocateFrameTexture(gl, grid, Math.max(32, (this.frameData.size) * 2));
      this.syncFrames(gl, grid);
      return;
    }

    const used = new Set(this.slots.values());
    let next = 0;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.framesTex);
    // Rows are tightly packed single bytes, not 4-byte aligned.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    for (const [timestamp, bytes] of pending) {
      while (used.has(next)) next++;
      gl.texSubImage3D(
        gl.TEXTURE_2D_ARRAY, 0, 0, 0, next,
        grid.width, grid.height, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, bytes,
      );
      this.slots.set(timestamp, next);
      used.add(next);
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  private allocateFrameTexture(gl: WebGL2RenderingContext, grid: RadarGrid, capacity: number) {
    this.framesTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.framesTex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8UI, grid.width, grid.height, capacity);
    // Integer textures can't be filtered; the shader does its own bilinear.
    setNearest(gl, gl.TEXTURE_2D_ARRAY);
    this.capacity = capacity;
  }

  private dropFrameTexture() {
    if (this.gl && this.framesTex) this.gl.deleteTexture(this.framesTex);
    this.framesTex = null;
    this.capacity = 0;
    this.slots.clear();
  }
}

function setNearest(gl: WebGL2RenderingContext, target: number) {
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

const VERTEX_SHADER = `#version 300 es
uniform mat4 u_matrix;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;
out vec2 v_uv;
void main() {
  v_uv = a_uv;
  gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
}`;

// Bilinear filtering is done on *colors*, after the LUT, not on the raw dBZ
// bytes: interpolating bytes between 0 (no data) and, say, a 40 dBZ cell
// would invent a ring of low-dBZ colors around every shower. Colorizing the
// four nearest texels and blending them reproduces the old image source's
// linearly filtered RGBA look instead.
const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2DArray;
uniform usampler2DArray u_frames;
uniform sampler2D u_lut;
uniform ivec2 u_size;
uniform int u_layerA;
uniform int u_layerB;
uniform float u_mix;
uniform float u_opacity;
in vec2 v_uv;
out vec4 fragColor;

vec4 texelColor(ivec2 p, int layer) {
  p = clamp(p, ivec2(0), u_size - 1);
  uint v = texelFetch(u_frames, ivec3(p, layer), 0).r;
  return texelFetch(u_lut, ivec2(int(v), 0), 0);
}

vec4 sampleFrame(int layer) {
  vec2 p = v_uv * vec2(u_size) - 0.5;
  ivec2 i = ivec2(floor(p));
  vec2 f = p - floor(p);
  vec4 top = mix(texelColor(i, layer), texelColor(i + ivec2(1, 0), layer), f.x);
  vec4 bottom = mix(texelColor(i + ivec2(0, 1), layer), texelColor(i + ivec2(1, 1), layer), f.x);
  return mix(top, bottom, f.y);
}

void main() {
  vec4 color = sampleFrame(u_layerA);
  if (u_mix > 0.0) color = mix(color, sampleFrame(u_layerB), u_mix);
  fragColor = color * u_opacity;
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`radar shader: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram();
  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`radar program: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}
