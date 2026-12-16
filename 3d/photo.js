// Shared 2.5D photo rig: a densely subdivided plane carrying one of our photographs, displaced
// by a depth map built at runtime, cover-fitted to the container, with a small pointer orbit.
import * as THREE from 'three';

export const SEGMENTS = 256;

export async function loadPhoto(url, renderer) {
  const tex = await new THREE.TextureLoader().loadAsync(url);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  return tex;
}

// Pixels of the photo at analysis resolution, as floats 0..1.
export function samplePixels(image, width) {
  const height = Math.round((width * image.height) / image.width);
  const c = document.createElement('canvas'); c.width = width; c.height = height;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(image, 0, 0, width, height);
  const d = g.getImageData(0, 0, width, height).data;
  const r = new Float32Array(width * height), gr = new Float32Array(width * height), b = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) { r[i] = d[i * 4] / 255; gr[i] = d[i * 4 + 1] / 255; b[i] = d[i * 4 + 2] / 255; }
  return { r, g: gr, b, w: width, h: height };
}

// Separable box blur, repeated: close to a gaussian. Edge pixels clamp.
export function blur(src, w, h, radius, passes = 3) {
  let a = Float32Array.from(src), t = new Float32Array(src.length);
  const r = Math.max(1, Math.round(radius));
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      let sum = 0; const row = y * w;
      for (let k = -r; k <= r; k++) sum += a[row + Math.min(w - 1, Math.max(0, k))];
      for (let x = 0; x < w; x++) {
        t[row + x] = sum / (2 * r + 1);
        sum += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += t[Math.min(h - 1, Math.max(0, k)) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = sum / (2 * r + 1);
        sum += t[Math.min(h - 1, y + r + 1) * w + x] - t[Math.max(0, y - r) * w + x];
      }
    }
  }
  return a;
}

// Pack up to four 0..1 channels into an RGBA texture (no premultiplication, linear filtering).
export function packMaps(w, h, channels) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 4; c++) {
    const v = channels[c] ? channels[c][i] : 0;
    data[i * 4 + c] = Math.max(0, Math.min(255, Math.round(v * 255)));
  }
  // Rows are top-down from the canvas; flip so v=0 is the bottom, like the photo texture.
  const flipped = new Uint8Array(data.length), row = w * 4;
  for (let y = 0; y < h; y++) flipped.set(data.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
  const t = new THREE.DataTexture(flipped, w, h, THREE.RGBAFormat);
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return t;
}

export const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// RGB (0..1) to hue degrees, saturation, value.
export function hsv(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d > 1e-5) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  return [(h + 360) % 360, max ? d / max : 0, max];
}

// Camera that cover-fits a plane of the photo's aspect into the container, aimed at a focus point,
// orbiting a few degrees with the pointer. Overscan keeps the plane edges off screen while orbiting.
const SPAN_MARGIN = 1.08; // breathing room around the span that must stay in view
const BAND_FADE = 0.22;   // uv height over which the photo melts into the page when it no longer covers

// Cover-fits the photo plane to the container. With `span` ([u0, u1] of the image width), the camera
// pulls back on narrow (portrait) containers until the span fits; the photo then no longer covers
// vertically and `rig.vFade` tells the shader how far to fade its top and bottom edges.
export function createRig(camera, aspect, { focus = [0.5, 0.5], zoom = 1, overscan = 1.08, orbit = [0.05, 0.03], span = null } = {}) {
  const planeH = 1, planeW = aspect;
  const target = new THREE.Vector3();
  let dist = 3;
  const rig = { planeW, planeH, target, fit, place, vFade: 0 };
  function fit(cw, ch) {
    const ca = cw / ch, tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    let visH = ca > aspect ? planeW / ca : planeH;
    visH = visH / overscan / zoom;
    let visW = visH * ca;
    let fx = (focus[0] - 0.5) * planeW;
    const fy = (focus[1] - 0.5) * -planeH;
    if (span) {
      const need = (span[1] - span[0]) * planeW * SPAN_MARGIN;
      if (visW < need) { visW = need; visH = need / ca; }
      const lo = (span[1] - 0.5) * planeW - visW / 2, hi = (span[0] - 0.5) * planeW + visW / 2;
      fx = lo <= hi ? Math.max(lo, Math.min(hi, fx)) : (lo + hi) / 2;
    }
    rig.vFade = visH * overscan > planeH * 1.001 ? BAND_FADE : 0;
    dist = visH / 2 / tan;
    const mx = Math.max(0, (planeW - visW * overscan) / 2), my = Math.max(0, (planeH - visH * overscan) / 2);
    target.set(Math.max(-mx, Math.min(mx, fx)), Math.max(-my, Math.min(my, fy)), 0);
  }
  function place(px, py) {
    const yaw = px * orbit[0], pitch = py * orbit[1];
    camera.position.set(target.x + Math.sin(yaw) * dist, target.y + Math.sin(pitch) * dist, Math.cos(yaw) * Math.cos(pitch) * dist);
    camera.lookAt(target);
  }
  return rig;
}

// Ray from the camera through an NDC point onto the displaced plane; returns uv or null.
const _ray = new THREE.Raycaster();
export function uvAt(ndc, camera, rig, depthAt, depthScale) {
  _ray.setFromCamera(ndc, camera);
  const { origin, direction } = _ray.ray;
  let z = 0, u = 0, v = 0;
  for (let k = 0; k < 4; k++) {
    const t = (z - origin.z) / direction.z;
    const x = origin.x + direction.x * t, y = origin.y + direction.y * t;
    u = x / rig.planeW + 0.5; v = y / rig.planeH + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    z = depthAt(u, v) * depthScale;
  }
  return [u, v];
}

// Shared GLSL: left and edge fade so the panel bleeds off the right and dissolves into the page.
export const FADE_GLSL = /* glsl */`
uniform vec2 uRes;
uniform vec4 uFade; // left, right, top, bottom fade widths as fractions of the canvas
uniform float uVFade; // fade of the photo's own top and bottom edges, in uv (set when it no longer covers)
float ramp(float w, float x) { return w <= 0.0 ? 1.0 : smoothstep(0.0, w, x); }
float edgeFade() {
  vec2 s = gl_FragCoord.xy / uRes;
  float a = ramp(uFade.x, s.x) * ramp(uFade.y, 1.0 - s.x) * ramp(uFade.w, s.y) * ramp(uFade.z, 1.0 - s.y);
  return a * ramp(uVFade, vUv.y) * ramp(uVFade, 1.0 - vUv.y);
}`;

// Smooth value noise for flicker and sway (GLSL).
export const NOISE_GLSL = /* glsl */`
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float noise1(float x) { float i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f); return mix(hash11(i), hash11(i + 1.0), f) * 2.0 - 1.0; }`;

// Shared mount options for the photo scenes. fit 'panel' (default) keeps each module's framed panel;
// 'cover' fills the container edge to edge with no built-in fade, for full-bleed use.
export function framing({ fit = 'panel', focus, edgeFade, fade } = {}, { panelFade, panelFocus, coverFocus }) {
  const cover = fit === 'cover';
  const useFade = edgeFade ?? !cover;
  return {
    cover,
    focus: focus ?? (cover ? coverFocus : panelFocus),
    fade: useFade ? (fade ?? panelFade) : [0, 0, 0, 0],
  };
}
