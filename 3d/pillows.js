// The hero photograph with living pillows. The camera is fixed and the wall, sofa and throw stay
// exactly as shot; only the marigold linen and plum velvet pillows move, by warping the photo's own
// texture inside soft masks found in the photo: they breathe, give under the pointer, squash when
// pressed and spring back.
import * as THREE from 'three';
import { createStage, loadTexture } from './stage.js';
import { framing, loadPhoto, createRig, uvAt, FADE_GLSL } from './photo.js';

const PHOTO = new URL('../media/hero.jpg', import.meta.url).href;
// Baked from the photo by bake.html. A: marigold warp weight, marigold dome, plum dome.
// B: plum warp weight, then the marigold and plum hit masks. JSON: each pillow's centre, base, half size.
const MAPS_A = new URL('./baked/pillows-a.png', import.meta.url).href;
const MAPS_B = new URL('./baked/pillows-b.png', import.meta.url).href;
const INFO = new URL('./baked/pillows.json', import.meta.url).href;
const MARIGOLD = 0, PLUM = 1;
const HIT = 0.5;                      // mask value that counts as "on the pillow"
const BREATH = { amp: [0.015, 0.013], rate: [1.25, 1.05], phase: [0, 2.1] }; // own rhythm per pillow
const SQUASH = { hover: [0.3, 0.24], press: 1, k: 55, c: 3.6, kick: 2.5 };   // underdamped: a soft bounce
const DENT = { radius: 0.06, hover: [0.4, 0.3], press: 1, k: 45, c: 4.2 };
const SUBSTEP = 1 / 120;
const TOUCH_HOLD = 0.28;
const NO_DEPTH = () => 0;

// Hit masks on the CPU, for which pillow is under the pointer (v from the bottom, as the shader sees it).
async function hitMasks(url) {
  const res = await fetch(url);
  const bmp = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const { width: w, height: h } = bmp;
  const g = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0);
  bmp.close();
  const d = g.getImageData(0, 0, w, h).data;
  const idx = (u, v) => Math.min(h - 1, Math.max(0, Math.floor((1 - v) * h))) * w + Math.min(w - 1, Math.max(0, Math.floor(u * w)));
  return (u, v) => { const i = idx(u, v) * 4; return [d[i + 1] / 255, d[i + 2] / 255]; };
}

const vertex = /* glsl */`
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

const fragment = /* glsl */`
uniform sampler2D uPhoto, uMaps, uMapsB;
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
  float wM = m.r, wP = texture2D(uMapsB, vUv).r;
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
  let maps = null, rig = null, acc = 0;

  const setup = (r) => { r.toneMapping = THREE.NoToneMapping; r.shadowMap.enabled = false; };
  const stage = createStage(container, { reducedMotion, setup, onFrame: frame, onResize: fit, antialias: false });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(22, 1, 0.05, 50);
  stage.scene = scene; stage.camera = camera;

  const v2 = () => [new THREE.Vector2(), new THREE.Vector2()];
  const uniforms = {
    uPhoto: { value: null }, uMaps: { value: null }, uMapsB: { value: null }, uTime: { value: 0 }, uAspect: { value: 1 }, uDim: { value: 0 },
    uBreathOn: { value: reducedMotion ? 0 : 1 },
    uCentre: { value: v2() }, uBase: { value: v2() }, uHalf: { value: v2() },
    uBreathAmp: { value: BREATH.amp }, uBreathRate: { value: BREATH.rate }, uBreathPhase: { value: BREATH.phase },
    uSquash: { value: [0, 0] },
    uDentC: { value: dent.c }, uDentA: { value: 0 }, uDentR: { value: DENT.radius }, uDentOn: { value: -1 },
    uRes: { value: new THREE.Vector2(1, 1) }, uFade: { value: new THREE.Vector4(...fade) }, uVFade: { value: 0 },
  };

  function fit(w, h) {
    uniforms.uRes.value.set(w * stage.renderer.getPixelRatio(), h * stage.renderer.getPixelRatio());
    if (!rig) return;
    rig.fit(w, h);
    uniforms.uVFade.value = rig.vFade;
    rig.place(0, 0);
  }

  async function build() {
    const [info, mapsA, mapsB, hitAt] = await Promise.all([
      fetch(INFO).then((r) => r.json()),
      loadTexture(MAPS_A, { flipY: true, mipmaps: false }),
      loadTexture(MAPS_B, { flipY: true, mipmaps: false }),
      hitMasks(MAPS_B),
    ]);
    stage.disposables.push(mapsA, mapsB);
    const photo = await loadPhoto(PHOTO, stage, 'pillows');
    const aspect = photo.width / photo.height;
    const shapes = info.shapes.map((s) => ({ centre: new THREE.Vector2(...s.centre), base: new THREE.Vector2(...s.base), half: new THREE.Vector2(...s.half) }));
    rig = createRig(camera, aspect, { focus, orbit: [0, 0], overscan: 1.02, span: cover ? PILLOW_SPAN : null });
    shapes.forEach((s, i) => {
      uniforms.uCentre.value[i].copy(s.centre); uniforms.uBase.value[i].copy(s.base); uniforms.uHalf.value[i].copy(s.half);
    });
    uniforms.uPhoto.value = photo.texture; uniforms.uMaps.value = mapsA; uniforms.uMapsB.value = mapsB; uniforms.uAspect.value = aspect;
    scene.add(new THREE.Mesh(
      new THREE.PlaneGeometry(aspect, 1),
      new THREE.ShaderMaterial({ uniforms, vertexShader: vertex, fragmentShader: fragment, transparent: true, toneMapped: false }),
    ));
    await stage.prepare([mapsA, mapsB]);
    maps = { shapes, hitAt };
  }
  // Resolves once the first frame is drawn, so the page can swap its still image for the canvas then.
  const ready = build().then(() => true, (err) => { if (!stage.isAbort(err)) console.error('pillows: failed to load', err); return false; });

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
    ready,
    _tick: (dt) => stage.tick(dt),
  };
}
