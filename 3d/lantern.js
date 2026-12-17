// The porch photograph as a 2.5D relief around its brass lantern. setProgress drives "goodnight":
// the evening light falls away, the porch lantern is the only light, then it gutters out to plum-black.

import * as THREE from 'three';
import { createStage, noise1 } from './stage.js';
import { framing, loadPhoto, samplePixels, blur, packMaps, smooth, createRig, uvAt, SEGMENTS, FADE_GLSL } from './photo.js';

const PHOTO = new URL('../media/porch.jpg', import.meta.url).href;
const ANALYSIS_W = 800;
const DEPTH_SCALE = 0.3;
const ORBIT = [0.06, 0.035];
const FLAME = [0.5285, 0.535];            // flame centre, uv with v from the top of the image
const LANTERN = [0.53, 0.49, 0.03, 0.105]; // lantern body ellipse: centre and radii
const REDUCED_MOTION_P = 0.4; // the still frame: lit by the porch light alone
const FLICKER = 0.09;          // candle flicker depth while the lantern burns steadily

const smoothP = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const bump = (x, c, w) => Math.exp(-(((x - c) / w) ** 2));

// Goodnight, as a function of scroll progress p (0..1):
//   0-0.15 evening as shot; 0.15-0.55 ambient light falls away, the lantern becomes the only light;
//   0.55-0.85 it gutters out (two dips, then the glow and its spill shrink back to the wick);
//   0.85-1 everything sinks to near-black plum, a last ember fading to nothing.
export function goodnight(p) {
  const fade = 1 - smoothP(0.62, 0.85, p);
  const dips = 1 - 0.65 * bump(p, 0.585, 0.012) - 0.5 * bump(p, 0.64, 0.014);
  return {
    ambient: smoothP(0.15, 0.55, p),       // 0 = evening light, 1 = gone
    lamp: fade * dips,                      // flame strength
    reach: 0.35 + 0.65 * fade,              // spill radius scale
    flicker: FLICKER + 0.25 * bump(p, 0.66, 0.08),
    ember: 0.35 * smoothP(0.7, 0.84, p) * (1 - smoothP(0.86, 1, p)),
    night: smoothP(0.85, 1, p),             // final sink to plum
  };
}

const ell = (u, v, cu, cv, ru, rv) => ((u - cu) / ru) ** 2 + ((v - cv) / rv) ** 2;

function buildMaps(image) {
  const px = samplePixels(image, ANALYSIS_W), { w, h } = px, n = w * h;
  const lantern = new Float32Array(n), opening = new Float32Array(n), village = new Float32Array(n), base = new Float32Array(n), near = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, u = x / w, v = y / h;
    const lum = 0.2126 * px.r[i] + 0.7152 * px.g[i] + 0.0722 * px.b[i];
    // The lantern: its body ellipse, weighted toward its lit glass and brass.
    const e = ell(u, v, ...LANTERN);
    lantern[i] = (1 - smooth(0.45, 1.1, e)) * Math.max(0.4, smooth(0.25, 0.7, lum));
    // The arch opening (sky, olive tree, hills): far. Kept a little inside the stone edge so the
    // depth step stretches sky, never masonry.
    const archTop = 0.06 + 0.5 * ((u - 0.74) / 0.17) ** 2;
    opening[i] = u > 0.582 && u < 0.9 && v < 0.572 && v > archTop ? 1 : 0;
    if (u > 0.988 && v < 0.55) opening[i] = 1;
    // Village lights on the far hills: tiny warm points that stay on at night.
    village[i] = u > 0.68 && u < 0.9 && v > 0.41 && v < 0.5 && lum > 0.42 && px.r[i] > px.b[i] * 1.3 ? 1 : 0;
    // Mid ground: lantern and its table, the urn, the daybed; the floor rises toward us; blurred leaves at left are nearest.
    let d = 0.22;
    d = Math.max(d, 0.42 * Math.exp(-Math.max(0, ell(u, v, 0.53, 0.56, 0.06, 0.16) - 0.6)));
    d = Math.max(d, 0.4 * Math.exp(-Math.max(0, ell(u, v, 0.635, 0.69, 0.06, 0.13) - 0.7)));
    d = Math.max(d, 0.55 * Math.exp(-Math.max(0, ell(u, v, 0.33, 0.75, 0.34, 0.22) - 0.6)));
    d = Math.max(d, 0.22 + 0.45 * smooth(0.72, 1.0, v));
    base[i] = d;
    near[i] = 1 - smooth(0.03, 0.2, u);
  }
  const open = blur(opening, w, h, 2, 2);
  const nearS = blur(near, w, h, 6, 2);
  const depth = new Float32Array(n);
  for (let i = 0; i < n; i++) depth[i] = Math.max(base[i] * (1 - open[i]) + 0.02 * open[i], 0.7 * nearS[i] + base[i] * (1 - nearS[i]));
  const depthS = blur(depth, w, h, 3, 2);
  const lanternS = blur(lantern, w, h, 1.5, 2);
  const villageS = blur(village, w, h, 1, 1).map((x) => Math.min(1, x * 3));
  const unused = new Float32Array(n);
  const tex = packMaps(w, h, [depthS, lanternS, unused, villageS]);
  const idx = (u, v) => Math.min(h - 1, Math.max(0, Math.floor((1 - v) * h))) * w + Math.min(w - 1, Math.max(0, Math.floor(u * w)));
  return { tex, w, h, channels: [depthS, lanternS, unused, villageS], depthAt: (u, v) => depthS[idx(u, v)] };
}

const vertex = /* glsl */`
uniform sampler2D uMaps;
uniform float uDepth;
varying vec2 vUv;
void main() {
  vUv = uv;
  vec3 p = position; p.z += texture2D(uMaps, uv).r * uDepth;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`;

const fragment = /* glsl */`
uniform sampler2D uPhoto, uMaps;
uniform float uAmbient, uLamp, uReach, uEmber, uNight, uAspect;
uniform vec2 uFlame;
varying vec2 vUv;
${FADE_GLSL}
const vec3 WARM = vec3(1.1, 0.96, 0.82);
const vec3 HALO = vec3(1.0, 0.62, 0.26);
const vec3 EMBER = vec3(1.0, 0.32, 0.06);
const vec3 PLUM = vec3(0.0070, 0.0037, 0.0070); // #140c14, linear
void main() {
  vec4 m = texture2D(uMaps, vUv);
  vec3 c = texture2D(uPhoto, vUv).rgb;
  float lantern = m.g, village = m.a;
  vec2 d = (vUv - uFlame) * vec2(uAspect, 1.0);
  float r2 = dot(d, d), s2 = uReach * uReach;

  // Light the lantern throws: long-tailed, taller than wide on the wall, shrinking as it gutters.
  float spill = 1.0 / pow(1.0 + (d.x * d.x / 0.006 + d.y * d.y / 0.016) / s2, 1.4);
  float light = 1.0 - (1.0 - lantern * uLamp) * (1.0 - spill * uLamp * (0.55 + 0.45 * uAmbient)) * (1.0 - village * 0.9);

  // As the evening light falls away, what the lantern does not reach sinks to a deep plum.
  vec3 night = c * vec3(0.035, 0.028, 0.05) + vec3(0.004, 0.002, 0.005);
  vec3 col = mix(c, night, uAmbient * (1.0 - light));
  col *= mix(vec3(1.0), WARM, uAmbient * spill * uLamp);

  float halo = exp(-r2 / (0.0009 * s2)) * 0.55 + exp(-r2 / (0.006 * s2)) * 0.25 + exp(-r2 / (0.03 * s2)) * 0.08;
  col += HALO * halo * uLamp * (0.25 + 0.75 * uAmbient);

  col = mix(col, PLUM, uNight);
  col += EMBER * exp(-r2 / 0.00012) * uEmber;

  gl_FragColor = vec4(col, edgeFade());
  #include <colorspace_fragment>
}`;

const LANTERN_SPAN = [0.46, 0.62]; // lantern, its table and bowls

export function mount(container, { reducedMotion = false, alpha = true, ...opts } = {}) {
  const { cover, focus, fade } = framing(opts, { panelFade: [0, 0, 0, 0], panelFocus: [0.52, 0.52], coverFocus: [0.52, 0.52] });
  const pointer = { ndc: new THREE.Vector2(), smooth: new THREE.Vector2(), inside: false };
  const zero = new THREE.Vector2();
  let rig = null, maps = null, disposed = false;
  let progress = reducedMotion ? REDUCED_MOTION_P : 0, target = progress, glow = 0;
  const flickerNoise = [noise1(31), noise1(47), noise1(59)];

  const stage = createStage(container, { reducedMotion, alpha, onFrame: frame, onResize: fit, antialias: false });
  const { renderer } = stage;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.shadowMap.enabled = false;
  if (!alpha) renderer.setClearColor(0x1a0f19, 1);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(22, 1, 0.05, 50);
  stage.scene = scene; stage.camera = camera;

  const uniforms = {
    uPhoto: { value: null }, uMaps: { value: null }, uDepth: { value: DEPTH_SCALE },
    uAmbient: { value: 0 }, uLamp: { value: 1 }, uReach: { value: 1 }, uEmber: { value: 0 }, uNight: { value: 0 },
    uAspect: { value: 1 }, uFlame: { value: new THREE.Vector2(FLAME[0], 1 - FLAME[1]) },
    uRes: { value: new THREE.Vector2(1, 1) }, uFade: { value: new THREE.Vector4(...fade) }, uVFade: { value: 0 },
  };

  function fit(w, h) {
    uniforms.uRes.value.set(w * renderer.getPixelRatio(), h * renderer.getPixelRatio());
    if (!rig) return;
    rig.fit(w, h);
    uniforms.uVFade.value = rig.vFade;
    rig.place(pointer.smooth.x, pointer.smooth.y);
  }

  loadPhoto(PHOTO, renderer).then((photo) => {
    if (disposed) { photo.dispose(); return; }
    maps = buildMaps(photo.image);
    const aspect = photo.image.width / photo.image.height;
    rig = createRig(camera, aspect, { focus, zoom: cover ? 1 : 1.45, orbit: ORBIT, overscan: 1.08, span: cover ? LANTERN_SPAN : null });
    uniforms.uPhoto.value = photo; uniforms.uMaps.value = maps.tex; uniforms.uAspect.value = aspect;
    scene.add(new THREE.Mesh(
      new THREE.PlaneGeometry(aspect, 1, Math.round(SEGMENTS * aspect), SEGMENTS),
      new THREE.ShaderMaterial({ uniforms, vertexShader: vertex, fragmentShader: fragment, transparent: alpha, toneMapped: false }),
    ));
    fit(stage.width, stage.height);
    stage.invalidate();
  }).catch((err) => console.error('lantern: photo failed to load', err));

  const onMove = (e) => {
    if (e.pointerType === 'touch') return;
    const r = stage.canvas.getBoundingClientRect();
    pointer.inside = true;
    pointer.ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1));
  };
  const onLeave = () => { pointer.inside = false; };
  stage.canvas.addEventListener('pointermove', onMove);
  stage.canvas.addEventListener('pointerleave', onLeave);

  function frame(dt, t) {
    if (!rig) return;
    progress += (target - progress) * Math.min(1, dt * 3);
    applyProgress(t);
    pointer.smooth.lerp(pointer.inside ? pointer.ndc : zero, Math.min(1, dt * 2.2));
    rig.place(pointer.smooth.x, pointer.smooth.y);
  }

  // Candle flicker: layered smooth noise, deeper while the flame gutters. Off for reduced motion.
  function flame(t, amount) {
    if (reducedMotion) return 1;
    const [a, b, c] = flickerNoise;
    return 1 + (a(t * 5.3) * 0.55 + b(t * 11.7) * 0.3 + c(t * 23) * 0.15) * amount;
  }

  function applyProgress(t = stage.time) {
    const g = goodnight(progress);
    const lamp = g.lamp * flame(t, g.flicker);
    uniforms.uAmbient.value = g.ambient; uniforms.uLamp.value = lamp; uniforms.uReach.value = g.reach;
    uniforms.uEmber.value = g.ember; uniforms.uNight.value = g.night;
    glow = Math.min(1, lamp + g.ember);
  }

  const flamePoint = new THREE.Vector3();
  function getGlow() {
    if (!rig) return { x: FLAME[0], y: FLAME[1], intensity: glow };
    const u = FLAME[0], v = 1 - FLAME[1];
    flamePoint.set((u - 0.5) * rig.planeW, v - 0.5, maps.depthAt(u, v) * DEPTH_SCALE);
    camera.updateMatrixWorld();
    flamePoint.project(camera);
    return { x: (flamePoint.x + 1) / 2, y: (1 - flamePoint.y) / 2, intensity: glow };
  }

  applyProgress(0);
  stage.start();

  return {
    destroy() {
      disposed = true;
      stage.canvas.removeEventListener('pointermove', onMove);
      stage.canvas.removeEventListener('pointerleave', onLeave);
      stage.dispose();
    },
    setProgress(p) {
      if (reducedMotion) return; // the still frame stays at the porch-light moment
      target = Math.max(0, Math.min(1, +p || 0));
      if (!stage.isAnimating()) { progress = target; applyProgress(); stage.invalidate(); }
    },
    poke() {},
    getGlow,
    _tick: (dt) => stage.tick(dt),
  };
}
