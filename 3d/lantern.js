// The porch photograph as a 2.5D relief around its brass lantern. setProgress drives "goodnight":
// the evening light falls away, the porch lantern is the only light, then it gutters out to plum-black.

import * as THREE from 'three';
import { createStage, noise1, loadTexture } from './stage.js';
import { framing, loadPhoto, createRig, SEGMENTS, FADE_GLSL } from './photo.js';

const PHOTO = new URL('../media/porch.jpg', import.meta.url).href;
// Baked from the photo by bake.html: depth, lantern body and village lights (r, g, b), flame depth.
const MAPS = new URL('./baked/lantern.png', import.meta.url).href;
const INFO = new URL('./baked/lantern.json', import.meta.url).href;
const DEPTH_SCALE = 0.3;
const ORBIT = [0.06, 0.035];
export const FLAME = [0.5285, 0.535];            // flame centre, uv with v from the top of the image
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
  float lantern = m.g, village = m.b;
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
  let rig = null, flameDepth = 0;
  let progress = reducedMotion ? REDUCED_MOTION_P : 0, target = progress, glow = 0;
  const flickerNoise = [noise1(31), noise1(47), noise1(59)];

  const setup = (r) => {
    r.toneMapping = THREE.NoToneMapping;
    r.shadowMap.enabled = false;
    if (!alpha) r.setClearColor(0x1a0f19, 1);
  };
  const stage = createStage(container, { reducedMotion, alpha, setup, onFrame: frame, onResize: fit, antialias: false });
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
    uniforms.uRes.value.set(w * stage.renderer.getPixelRatio(), h * stage.renderer.getPixelRatio());
    if (!rig) return;
    rig.fit(w, h);
    uniforms.uVFade.value = rig.vFade;
    rig.place(pointer.smooth.x, pointer.smooth.y);
  }

  async function build() {
    const [info, maps] = await Promise.all([
      fetch(INFO).then((r) => r.json()),
      loadTexture(MAPS, { flipY: true, mipmaps: false }),
    ]);
    stage.disposables.push(maps);
    flameDepth = info.flameDepth;
    const photo = await loadPhoto(PHOTO, stage, 'lantern');
    const aspect = photo.width / photo.height;
    const geometry = await stage.job('lantern mesh', () => new THREE.PlaneGeometry(aspect, 1, Math.round(SEGMENTS * aspect), SEGMENTS));
    rig = createRig(camera, aspect, { focus, zoom: cover ? 1 : 1.45, orbit: ORBIT, overscan: 1.08, span: cover ? LANTERN_SPAN : null });
    uniforms.uPhoto.value = photo.texture; uniforms.uMaps.value = maps; uniforms.uAspect.value = aspect;
    scene.add(new THREE.Mesh(
      geometry,
      new THREE.ShaderMaterial({ uniforms, vertexShader: vertex, fragmentShader: fragment, transparent: alpha, toneMapped: false }),
    ));
    await stage.prepare([maps]);
  }
  // Resolves once the first frame is drawn, so the page can swap its still image for the canvas then.
  const ready = build().then(() => true, (err) => { if (!stage.isAbort(err)) console.error('lantern: failed to load', err); return false; });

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
    flamePoint.set((u - 0.5) * rig.planeW, v - 0.5, flameDepth * DEPTH_SCALE);
    camera.updateMatrixWorld();
    flamePoint.project(camera);
    return { x: (flamePoint.x + 1) / 2, y: (1 - flamePoint.y) / 2, intensity: glow };
  }

  applyProgress(0);
  stage.start();

  return {
    destroy() {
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
    ready,
    _tick: (dt) => stage.tick(dt),
  };
}
