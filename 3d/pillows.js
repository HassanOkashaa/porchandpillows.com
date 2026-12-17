// The hero photograph with living pillows. The camera is fixed and the wall, sofa and throw stay
// exactly as shot; only the marigold linen and plum velvet pillows move, by warping the photo's own
// texture inside soft masks found in the photo: they breathe, give under the pointer, squash when
// pressed and spring back.
import * as THREE from 'three';
import { createStage } from './stage.js';
import { framing, loadPhoto, samplePixels, blur, packMaps, hsv, createRig, uvAt, FADE_GLSL } from './photo.js';

const PHOTO = new URL('../media/hero.jpg', import.meta.url).href;
const ANALYSIS_W = 640;
const MARIGOLD = 0, PLUM = 1;
const HIT = 0.5;                      // mask value that counts as "on the pillow"
const BREATH = { amp: [0.015, 0.013], rate: [1.25, 1.05], phase: [0, 2.1] }; // own rhythm per pillow
const SQUASH = { hover: [0.3, 0.24], press: 1, k: 55, c: 3.6, kick: 2.5 };   // underdamped: a soft bounce
const DENT = { radius: 0.06, hover: [0.4, 0.3], press: 1, k: 45, c: 4.2 };
const SUBSTEP = 1 / 120;
const TOUCH_HOLD = 0.28;
const NO_DEPTH = () => 0;

// Regions of this photograph, in uv with v measured from the top (as in the image file).
const ROI = { marigold: [0.452, 0.33, 0.78, 0.75], plum: [0.6, 0.24, 0.97, 0.73] };
const inBox = (u, v, [u0, v0, u1, v1]) => u > u0 && u < u1 && v > v0 && v < v1;

// Any background pocket not connected to the image border is a hole inside the pillow: fill it.
function fillHoles(m, w, h) {
  const seen = new Uint8Array(w * h), stack = [];
  const push = (i) => { if (!m[i] && !seen[i]) { seen[i] = 1; stack.push(i); } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop(), x = i % w;
    if (x > 0) push(i - 1); if (x < w - 1) push(i + 1); if (i >= w) push(i - w); if (i < w * (h - 1)) push(i + w);
  }
  return m.map((v, i) => (v || !seen[i] ? 1 : 0));
}

// Centre, base and half size of a pillow mask, in uv with v from the bottom (as the shader sees it).
function shapeOf(m, w, h) {
  let n = 0, sx = 0, sy = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!m[y * w + x]) continue;
    n++; sx += x; sy += y; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const cx = sx / n / w;
  return {
    centre: new THREE.Vector2(cx, 1 - sy / n / h),
    base: new THREE.Vector2(cx, 1 - y1 / h),          // where it sits on the sofa
    half: new THREE.Vector2((x1 - x0) / 2 / w, (y1 - y0) / 2 / h),
  };
}

// ---------- pillow masks from the photograph ----------
function buildMaps(image) {
  const px = samplePixels(image, ANALYSIS_W), { w, h } = px, n = w * h;
  const mari = new Float32Array(n), plum = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, u = x / w, v = y / h;
    const [hue, s, val] = hsv(px.r[i], px.g[i], px.b[i]);
    if (inBox(u, v, ROI.marigold) && s > 0.52 && val > 0.28 && hue > 18 && hue < 48) mari[i] = 1;
    else if (inBox(u, v, ROI.plum) && (hue < 16 || hue > 290) && val < 0.55 && s > 0.3) plum[i] = 1;
  }
  // Close the holes left by highlights and folds; the marigold sits in front, so plum stops where it starts.
  const close = (m) => blur(m, w, h, 3, 2).map((x) => (x > 0.42 ? 1 : 0));
  const M = fillHoles(close(mari), w, h), P = fillHoles(close(plum), w, h).map((x, i) => (M[i] ? 0 : x));

  // Dome: 1 in the middle of a pillow, falling to its seam (shading strength).
  const dome = (m) => {
    const b = blur(m, w, h, w * 0.035, 3);
    let mx = 0; b.forEach((x, i) => { if (m[i]) mx = Math.max(mx, x); });
    return b.map((x, i) => m[i] * Math.pow(Math.min(1, Math.max(0, x / mx)), 0.65)); // running sums can dip below 0
  };
  // Warp weight: the pillow plus a soft margin, so its outline can move with no seam against wall or sofa.
  const dilate = (m, r) => blur(m, w, h, r, 1).map((x) => (x > 0.02 ? 1 : 0));
  const weight = (m) => blur(dilate(m, 7), w, h, 4, 2).map((x) => Math.min(1, x * 1.15));
  const wM = weight(M), core = blur(M, w, h, 2, 1);
  const wP = weight(P).map((x, i) => x * (1 - core[i])); // the front pillow's fabric never follows the back one
  const dM = blur(dome(M), w, h, 1.5, 1), dP = blur(dome(P), w, h, 1.5, 1);
  const hitM = blur(M, w, h, 1.5, 1), hitP = blur(P, w, h, 1.5, 1);

  const tex = packMaps(w, h, [wM, dM, dP, wP]);
  const idx = (u, v) => Math.min(h - 1, Math.max(0, Math.floor((1 - v) * h))) * w + Math.min(w - 1, Math.max(0, Math.floor(u * w)));
  return {
    tex,
    shapes: [shapeOf(M, w, h), shapeOf(P, w, h)],
    hitAt: (u, v) => { const i = idx(u, v); return [hitM[i], hitP[i]]; },
  };
}

const vertex = /* glsl */`
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

const fragment = /* glsl */`
uniform sampler2D uPhoto, uMaps;
uniform float uTime, uAspect, uBreathOn, uDim;
uniform vec2 uCentre[2], uBase[2], uHalf[2];
uniform float uBreathAmp[2], uBreathRate[2], uBreathPhase[2], uSquash[2];
uniform vec2 uDentC; uniform float uDentA, uDentR; uniform int uDentOn; // uDentOn: which pillow, -1 none
varying vec2 vUv;
${FADE_GLSL}
#define DENT_PULL 0.7
#define BULGE 0.018
#define CORNER_LIFT 0.024

// Where pillow i's fabric at x came from: breathing and squash about the base, a lean and a corner
// lift toward the press. Returns an offset to subtract from x.
vec2 pillowWarp(int i, vec2 x, out float breath) {
  breath = uBreathOn * uBreathAmp[i] * sin(uTime * uBreathRate[i] + uBreathPhase[i]);
  float s = uSquash[i];
  vec2 fromBase = x - uBase[i];
  vec2 disp = fromBase * breath * vec2(0.8, 1.2);             // inflate upward from the sofa
  disp += fromBase * vec2(0.06, -0.12) * s;                  // squash: lower and wider
  if (uDentOn == i) disp += (uDentC - uCentre[i]) * 0.08 * s;  // lean into the pointer
  vec2 q = (x - uCentre[i]) / uHalf[i];
  float corner = clamp(q.x * q.x * q.y * q.y, 0.0, 1.0);
  disp += vec2(sign(q.x) * 0.4, 1.0) * corner * CORNER_LIFT * max(s, 0.0);
  return disp;
}

void main() {
  vec4 m = texture2D(uMaps, vUv);
  float wM = m.r, wP = m.a;
  float bM, bP;
  vec2 uv = vUv - pillowWarp(0, vUv, bM) * wM - pillowWarp(1, vUv, bP) * wP;

  // The dent: fabric drawn in toward the press point, pushed out in a ring around it.
  float onPillow = uDentOn == 0 ? wM : (uDentOn == 1 ? wP : 0.0);
  float dome = uDentOn == 0 ? m.g : (uDentOn == 1 ? m.b : 0.0);
  vec2 dd = (vUv - uDentC) * vec2(uAspect, 1.0);
  float r2 = dot(dd, dd), R2 = uDentR * uDentR, r = sqrt(r2);
  float g = exp(-r2 / R2) * uDentA * onPillow;
  float ring = exp(-pow((r - uDentR * 1.45) / (uDentR * 0.5), 2.0)) * uDentA * onPillow;
  uv += (vUv - uDentC) * g * DENT_PULL;
  uv -= normalize(vUv - uDentC + 1e-6) * ring * BULGE;
  vec4 c = texture2D(uPhoto, uv);

  // Shade the dent as a lit surface (light from the window, left): a soft floor, a bunched bright rim.
  float shadeW = g * smoothstep(0.0, 0.3, dome);
  vec2 grad = shadeW * 2.0 * dd / R2 * 0.07;
  vec3 n = normalize(vec3(grad, 1.0));
  vec3 L = normalize(vec3(-0.75, 0.3, 0.6));
  float lit = dot(n, L) - L.z;
  float shade = (1.0 - 0.36 * shadeW) * (1.0 + 2.0 * lit) * (1.0 + 0.3 * ring * smoothstep(0.0, 0.3, dome));
  c.rgb *= clamp(shade, 0.55, 1.35);
  if (uDentOn == 1) { // velvet: crushed pile turns its sheen to the light
    c.rgb *= 1.0 + 0.55 * ring * m.b + 0.25 * shadeW; // proportional, so the pile stays plum
  }
  // A breath catches a little more light on the dome; a squash darkens it slightly.
  c.rgb *= 1.0 + (bM * 3.0 - uSquash[0] * 0.05) * m.g + (bP * 3.0 - uSquash[1] * 0.05) * m.b;

  c.rgb *= 1.0 - uDim; // scroll-out darkening, drawn here instead of a full-screen overlay
  gl_FragColor = vec4(c.rgb, edgeFade());
  #include <colorspace_fragment>
}`;

const PANEL_FADE = [0.3, 0, 0.06, 0.06];
const PILLOW_SPAN = [0.445, 0.88]; // marigold whole, most of the plum (masks: 0.455-0.728, 0.637-0.93)

const spring = (s, k, c, dt) => { s.v += (-k * (s.a - s.target) - c * s.v) * dt; s.a += s.v * dt; };

export function mount(container, { reducedMotion = false, ...opts } = {}) {
  const { cover, focus, fade } = framing(opts, { panelFade: PANEL_FADE, panelFocus: [0.62, 0.5], coverFocus: [0.62, 0.55] });
  const pointer = { ndc: new THREE.Vector2(), inside: false, down: false, moved: false, touchUntil: 0, pokeNow: false };
  const squash = [{ a: 0, v: 0, target: 0 }, { a: 0, v: 0, target: 0 }];
  const dent = { a: 0, v: 0, target: 0, which: -1, c: new THREE.Vector2(0.6, 0.5), tc: new THREE.Vector2(0.6, 0.5) };
  let maps = null, rig = null, acc = 0, disposed = false;

  const stage = createStage(container, { reducedMotion, onFrame: frame, onResize: fit, antialias: false });
  const { renderer } = stage;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.shadowMap.enabled = false;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(22, 1, 0.05, 50);
  stage.scene = scene; stage.camera = camera;

  const v2 = () => [new THREE.Vector2(), new THREE.Vector2()];
  const uniforms = {
    uPhoto: { value: null }, uMaps: { value: null }, uTime: { value: 0 }, uAspect: { value: 1 }, uDim: { value: 0 },
    uBreathOn: { value: reducedMotion ? 0 : 1 },
    uCentre: { value: v2() }, uBase: { value: v2() }, uHalf: { value: v2() },
    uBreathAmp: { value: BREATH.amp }, uBreathRate: { value: BREATH.rate }, uBreathPhase: { value: BREATH.phase },
    uSquash: { value: [0, 0] },
    uDentC: { value: dent.c }, uDentA: { value: 0 }, uDentR: { value: DENT.radius }, uDentOn: { value: -1 },
    uRes: { value: new THREE.Vector2(1, 1) }, uFade: { value: new THREE.Vector4(...fade) }, uVFade: { value: 0 },
  };

  function fit(w, h) {
    uniforms.uRes.value.set(w * renderer.getPixelRatio(), h * renderer.getPixelRatio());
    if (!rig) return;
    rig.fit(w, h);
    uniforms.uVFade.value = rig.vFade;
    rig.place(0, 0);
  }

  loadPhoto(PHOTO, renderer).then((photo) => {
    if (disposed) { photo.dispose(); return; }
    maps = buildMaps(photo.image);
    const aspect = photo.image.width / photo.image.height;
    rig = createRig(camera, aspect, { focus, orbit: [0, 0], overscan: 1.02, span: cover ? PILLOW_SPAN : null });
    maps.shapes.forEach((s, i) => {
      uniforms.uCentre.value[i].copy(s.centre); uniforms.uBase.value[i].copy(s.base); uniforms.uHalf.value[i].copy(s.half);
    });
    uniforms.uPhoto.value = photo; uniforms.uMaps.value = maps.tex; uniforms.uAspect.value = aspect;
    scene.add(new THREE.Mesh(
      new THREE.PlaneGeometry(aspect, 1),
      new THREE.ShaderMaterial({ uniforms, vertexShader: vertex, fragmentShader: fragment, transparent: true, toneMapped: false }),
    ));
    fit(stage.width, stage.height);
    stage.invalidate();
  }).catch((err) => console.error('pillows: photo failed to load', err));

  // ---------- input ----------
  const setNdc = (e) => {
    const r = stage.canvas.getBoundingClientRect();
    pointer.ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    pointer.moved = true;
  };
  const onMove = (e) => { if (e.pointerType === 'touch') return; pointer.inside = true; setNdc(e); };
  const onLeave = (e) => { if (e.pointerType === 'touch') return; pointer.inside = false; pointer.down = false; pointer.moved = true; };
  const onDown = (e) => {
    setNdc(e); pointer.down = true; pointer.pokeNow = true;
    if (e.pointerType === 'touch') { pointer.inside = true; pointer.touchUntil = stage.time + TOUCH_HOLD; }
  };
  const onUp = (e) => { if (e.pointerType !== 'touch') { pointer.down = false; pointer.moved = true; } };
  const canvas = stage.canvas;
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('pointerdown', onDown);
  window.addEventListener('pointerup', onUp);

  // Which pillow is under the pointer (or none: wall, sofa and throw never react).
  function resolvePointer() {
    if (!pointer.moved || !maps) return;
    pointer.moved = false;
    const uv = pointer.inside ? uvAt(pointer.ndc, camera, rig, NO_DEPTH, 0) : null;
    const hit = uv ? maps.hitAt(uv[0], uv[1]) : [0, 0];
    const which = hit[MARIGOLD] >= HIT ? MARIGOLD : hit[PLUM] >= HIT ? PLUM : -1;
    squash.forEach((s, i) => { s.target = i === which ? (pointer.down ? SQUASH.press : SQUASH.hover[i]) : 0; });
    if (which < 0) { dent.target = 0; pointer.pokeNow = false; return; }
    if (which !== dent.which || Math.abs(dent.a) < 0.02) { dent.which = which; dent.c.set(uv[0], uv[1]); }
    dent.tc.set(uv[0], uv[1]);
    dent.target = pointer.down ? DENT.press : DENT.hover[which];
    if (pointer.pokeNow) { squash[which].v += SQUASH.kick; pointer.pokeNow = false; }
  }

  function step(dt) {
    spring(dent, DENT.k, DENT.c, dt);
    dent.c.lerp(dent.tc, Math.min(1, dt * 14));
    for (const s of squash) spring(s, SQUASH.k, SQUASH.c, dt);
  }

  function frame(dt, t) {
    if (!maps) return;
    if (pointer.touchUntil && t > pointer.touchUntil) { pointer.touchUntil = 0; pointer.down = false; pointer.inside = false; pointer.moved = true; }
    resolvePointer();
    acc += dt;
    while (acc >= SUBSTEP) { step(SUBSTEP); acc -= SUBSTEP; }
    uniforms.uTime.value = t;
    uniforms.uDentA.value = Math.max(-0.3, dent.a);
    uniforms.uDentOn.value = dent.which;
    uniforms.uSquash.value[0] = squash[0].a; uniforms.uSquash.value[1] = squash[1].a;
  }

  stage.start();

  return {
    destroy() {
      disposed = true;
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
      stage.dispose();
    },
    setProgress() {},
    setDim(x) { if (uniforms.uDim.value !== x) { uniforms.uDim.value = x; stage.invalidate(); } },
    // Press the marigold pillow briefly, as a tap would.
    poke() {
      if (reducedMotion || !maps) return;
      const { centre } = maps.shapes[MARIGOLD];
      dent.which = MARIGOLD; dent.c.copy(centre); dent.tc.copy(centre); dent.target = DENT.press;
      squash[MARIGOLD].target = SQUASH.press; squash[MARIGOLD].v += SQUASH.kick;
      pointer.touchUntil = stage.time + TOUCH_HOLD; pointer.down = true;
    },
    _tick: (dt) => stage.tick(dt),
  };
}
