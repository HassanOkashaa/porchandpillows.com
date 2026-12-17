// Shared 2.5D photo rig: a plane carrying one of our photographs, displaced by a depth map baked
// offline (bake.html), cover-fitted to the container, with a small pointer orbit.
import * as THREE from 'three';

export const SEGMENTS = 256;

// Photo decoded off the main thread at full resolution, then uploaded in strips of about
// STRIP_BYTES, one strip per queued step, so no frame carries more than a few ms of upload.
const STRIP_BYTES = 1.2e6;

export async function loadPhoto(url, stage, name) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const full = await createImageBitmap(await res.blob(), { imageOrientation: 'flipY', premultiplyAlpha: 'none' });
  let renderer;
  try { renderer = await stage.context; } catch (err) { full.close(); throw err; }
  const { width, height } = full;
  const target = new THREE.WebGLRenderTarget(width, height, {
    depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
    colorSpace: THREE.SRGBColorSpace, anisotropy: renderer.capabilities.getMaxAnisotropy(),
  });
  stage.disposables.push(target);
  const texture = target.texture;
  try {
    await stage.job(name + ' photo alloc', () => renderer.initRenderTarget(target));
    const rows = Math.max(1, Math.floor(STRIP_BYTES / (width * 4)));
    for (let y = 0; y < height; y += rows) {
      const strip = await createImageBitmap(full, 0, y, width, Math.min(rows, height - y), { premultiplyAlpha: 'none' });
      await stage.job(name + ' photo strip', () => {
        const src = new THREE.Texture(strip);
        src.flipY = false;
        src.colorSpace = THREE.SRGBColorSpace;
        texture.generateMipmaps = y + rows >= height; // mipmaps once, with the last strip
        renderer.copyTextureToTexture(src, texture, null, new THREE.Vector2(0, y));
      }).finally(() => strip.close());
    }
  } finally {
    full.close();
  }
  return { texture, width, height };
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
