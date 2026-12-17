// Shared lifecycle and procedural-texture helpers for the Porch & Pillows 3D objects.
// One renderer per object; renders only while visible and the tab is shown.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const DPR_CAP = 1.5; // full-bleed canvases: 2x costs 78% more pixels for little visible gain
const MAX_DT = 1 / 20; // clamp after a pause so physics never explodes

export function createStage(container, { reducedMotion = false, alpha = true, antialias = true, onFrame, onResize } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias, alpha, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, DPR_CAP));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  if (alpha) renderer.setClearColor(0x000000, 0);

  const canvas = renderer.domElement;
  Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%', touchAction: 'pan-y' });
  container.appendChild(canvas);

  const stage = { renderer, canvas, scene: null, camera: null, width: 1, height: 1, time: 0, disposables: [] };
  const animate = !reducedMotion;
  let raf = 0, queued = 0, last = 0, visible = true, disposed = false;

  const render = () => { if (stage.scene && stage.camera) renderer.render(stage.scene, stage.camera); };

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min((now - last) / 1000, MAX_DT);
    last = now;
    stage.time += dt;
    onFrame?.(dt, stage.time);
    render();
  }

  function sync() {
    const run = animate && visible && !document.hidden && !disposed;
    if (run && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
    else if (!run && raf) { cancelAnimationFrame(raf); raf = 0; }
  }

  function resize() {
    const w = Math.max(1, container.clientWidth), h = Math.max(1, container.clientHeight);
    stage.width = w; stage.height = h;
    renderer.setSize(w, h, false);
    if (stage.camera?.isPerspectiveCamera) { stage.camera.aspect = w / h; stage.camera.updateProjectionMatrix(); }
    onResize?.(w, h);
    render();
  }

  // Render one frame when the loop is not running (reduced motion, paused, setProgress).
  stage.invalidate = () => {
    if (raf || queued || disposed) return;
    queued = requestAnimationFrame(() => { queued = 0; render(); });
  };
  stage.isAnimating = () => !!raf;
  // Advance and draw one frame by hand (review tooling, background tabs where rAF is paused).
  stage.tick = (dt = 1 / 60) => { stage.time += dt; onFrame?.(dt, stage.time); render(); };

  const ro = new ResizeObserver(resize);
  const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; sync(); }, { rootMargin: '120px' });

  stage.start = () => { ro.observe(container); io.observe(container); document.addEventListener('visibilitychange', sync); resize(); sync(); };

  stage.dispose = () => {
    disposed = true;
    cancelAnimationFrame(raf); cancelAnimationFrame(queued); raf = queued = 0;
    ro.disconnect(); io.disconnect();
    document.removeEventListener('visibilitychange', sync);
    if (stage.scene) disposeScene(stage.scene);
    stage.disposables.forEach((d) => d.dispose());
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  };
  return stage;
}

export function disposeScene(scene) {
  const textures = new Set();
  const collect = (m) => { for (const k in m) { const v = m[k]; if (v && v.isTexture) textures.add(v); } m.dispose(); };
  scene.traverse((o) => {
    o.geometry?.dispose();
    if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(collect);
    if (o.isLight && o.shadow?.map) o.shadow.map.dispose();
    if (o.isLight && o.map) textures.add(o.map);
  });
  if (scene.environment) textures.add(scene.environment);
  textures.forEach((t) => t.dispose());
}

// RoomEnvironment, re-lit warm: tinted walls and marigold-white panels, so metal reflects evening light.
export function warmEnvironment(renderer, { panel = 0xffd9a0, wall = 0xe8d6c0, sigma = 0.04 } = {}) {
  const room = new RoomEnvironment();
  const panelC = new THREE.Color(panel), wallC = new THREE.Color(wall);
  room.traverse((o) => {
    if (!o.isMesh) return;
    if (o.material.isMeshBasicMaterial) o.material.color.multiply(panelC);
    else o.material.color.copy(wallC);
  });
  const pmrem = new THREE.PMREMGenerator(renderer);
  const target = pmrem.fromScene(room, sigma);
  room.dispose();
  pmrem.dispose();
  return target; // caller disposes the render target
}

// ---------- deterministic noise ----------
export function rng(seed = 1) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

// Tileable 2D value noise with integer period.
export function tileNoise(period, seed = 1) {
  const r = rng(seed);
  const g = new Float32Array(period * period).map(() => r());
  return (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    let xf = x - xi, yf = y - yi;
    xf = xf * xf * (3 - 2 * xf); yf = yf * yf * (3 - 2 * yf);
    const x0 = ((xi % period) + period) % period, y0 = ((yi % period) + period) % period;
    const x1 = (x0 + 1) % period, y1 = (y0 + 1) % period;
    const a = g[y0 * period + x0], b = g[y0 * period + x1], c = g[y1 * period + x0], d = g[y1 * period + x1];
    return (a + (b - a) * xf) + ((c + (d - c) * xf) - (a + (b - a) * xf)) * yf;
  };
}

// Tileable fractal noise over a texture of `size` px; base period in lattice cells.
export function fbmField(size, period, octaves, seed, gain = 0.5) {
  const out = new Float32Array(size * size);
  const layers = [];
  for (let o = 0; o < octaves; o++) layers.push({ n: tileNoise(period << o, seed + o * 101), p: period << o, a: Math.pow(gain, o) });
  let norm = 0; layers.forEach((l) => (norm += l.a));
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let v = 0;
    for (const l of layers) v += l.a * l.n((x / size) * l.p, (y / size) * l.p);
    out[y * size + x] = v / norm;
  }
  return out;
}

// Smooth 1D noise for flicker and breeze (-1..1).
export function noise1(seed = 1) {
  const n = tileNoise(256, seed);
  return (t) => n(t, 0.5) * 2 - 1;
}

// ---------- texture builders ----------
function dataTexture(data, size, { srgb = false, repeat = 1 } = {}) {
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.repeat.set(repeat, repeat);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

export function normalFromHeight(h, size, strength = 1, opts) {
  const d = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const xl = (x - 1 + size) % size, xr = (x + 1) % size, yd = (y - 1 + size) % size, yu = (y + 1) % size;
    const dx = (h[y * size + xr] - h[y * size + xl]) * strength;
    const dy = (h[yu * size + x] - h[yd * size + x]) * strength;
    const inv = 1 / Math.hypot(dx, dy, 1);
    const i = (y * size + x) * 4;
    d[i] = (-dx * inv * 0.5 + 0.5) * 255; d[i + 1] = (-dy * inv * 0.5 + 0.5) * 255; d[i + 2] = (inv * 0.5 + 0.5) * 255; d[i + 3] = 255;
  }
  return dataTexture(d, size, opts);
}

export function greyTexture(v, size, opts) { // v in 0..1
  const d = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) { const c = Math.max(0, Math.min(255, v[i] * 255)); d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = c; d[i * 4 + 3] = 255; }
  return dataTexture(d, size, opts);
}

export function canvasTexture(canvas, { srgb = true } = {}) {
  const t = new THREE.CanvasTexture(canvas);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// Radial glow sprite texture (centre colour to transparent).
export function glowTexture(stops, size = 256) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  stops.forEach(([o, col]) => grad.addColorStop(o, col));
  g.fillStyle = grad; g.fillRect(0, 0, size, size);
  return canvasTexture(c);
}

// Woven plain-weave linen: height, colour variation, roughness. Tileable.
export const smoothstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
