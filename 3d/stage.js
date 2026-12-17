// Shared lifecycle for the Porch & Pillows 3D objects. One renderer per object; renders only while
// visible and the tab is shown. Every heavy step (upload, compile, first frame) runs through one
// page-wide queue, one step per frame, so loading never costs a dropped frame.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const DPR_CAP = 1.5; // full-bleed canvases: 2x costs 78% more pixels for little visible gain
const MAX_DT = 1 / 20; // clamp after a pause so physics never explodes

// ---------- one heavy step per frame, for all objects on the page ----------
const jobs = [];
let pumping = false;
const ABORTED = 'stage disposed';

export function enqueue(name, fn) {
  return new Promise((resolve, reject) => { jobs.push({ name, fn, resolve, reject }); if (!pumping) pump(); });
}

// Each step runs right after a frame is painted, leaving the next frame its whole budget. A step that
// returns a promise (a parallel compile) does not hold the queue; its caller awaits it.
function pump() {
  pumping = true;
  requestAnimationFrame(() => setTimeout(() => {
    const job = jobs.shift(), t0 = performance.now();
    try { job.resolve(job.fn()); } catch (err) { job.reject(err); }
    performance.measure('3d ' + job.name, { start: t0, end: performance.now() });
    if (jobs.length) pump(); else pumping = false;
  }, 0));
}

// A baked image as a texture, decoded off the main thread. Upload happens in stage.prepare.
export async function loadTexture(url, { srgb = false, flipY = false, repeat = false, mipmaps = true, anisotropy = 1 } = {}) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const opts = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  if (flipY) opts.imageOrientation = 'flipY';
  const t = new THREE.Texture(await createImageBitmap(await res.blob(), opts));
  t.flipY = false; // ImageBitmaps are flipped at decode instead
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = mipmaps;
  t.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.anisotropy = anisotropy;
  t.needsUpdate = true;
  return t;
}

export function createStage(container, { reducedMotion = false, alpha = true, antialias = true, setup, onFrame, onResize } = {}) {
  // The canvas exists at once (for listeners and layout); the WebGL context, ~10-20 ms to create,
  // is made in its own queued step. `setup(renderer)` configures it there.
  const canvas = document.createElement('canvas');
  Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%', touchAction: 'pan-y' });
  container.appendChild(canvas);

  const stage = { renderer: null, canvas, scene: null, camera: null, width: 1, height: 1, time: 0, disposables: [] };
  const animate = !reducedMotion;
  let raf = 0, queued = 0, last = 0, visible = true, disposed = false, renderer = null;

  stage.ready = false; // set by prepare() once everything is uploaded and compiled
  const render = () => { if (stage.ready) renderer.render(stage.scene, stage.camera); };

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min((now - last) / 1000, MAX_DT);
    last = now;
    if (!stage.ready) return;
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
    if (!renderer) return;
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
  stage.tick = (dt = 1 / 60) => { if (!stage.ready) return; stage.time += dt; onFrame?.(dt, stage.time); render(); };

  // A queued step for this object; skipped once the object is destroyed.
  stage.job = (name, fn) => enqueue(name, () => (disposed ? Promise.reject(new Error(ABORTED)) : fn()));
  stage.isAbort = (err) => err?.message === ABORTED;

  stage.context = stage.job('context', () => {
    renderer = new THREE.WebGLRenderer({ canvas, antialias, alpha, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, DPR_CAP));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    if (alpha) renderer.setClearColor(0x000000, 0);
    setup?.(renderer);
    stage.renderer = renderer;
    resize();
    return renderer;
  });
  stage.context.catch(() => {}); // destroyed before it ran: every awaiting step sees the abort

  // Upload each texture in its own frame, compile every program in parallel, then draw the first
  // frame on its own. Call once the scene is complete.
  stage.prepare = async (textures = []) => {
    await stage.context;
    for (const t of textures) await stage.job('upload', () => renderer.initTexture(t));
    await stage.job('compile', () => renderer.compileAsync(stage.scene, stage.camera));
    await stage.job('first frame', () => { stage.ready = true; resize(); });
  };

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
    if (renderer) { renderer.dispose(); renderer.forceContextLoss(); }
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
// The steps of PMREMGenerator.fromScene (three r170 internals), one per frame, with the room's
// programs compiled in parallel first: about 5 ms per frame instead of 30 ms in one.
export async function warmEnvironment(stage, { panel = 0xffd9a0, wall = 0xe8d6c0, sigma = 0.04 } = {}) {
  const renderer = await stage.context;
  const room = new RoomEnvironment();
  const panelC = new THREE.Color(panel), wallC = new THREE.Color(wall);
  room.traverse((o) => {
    if (!o.isMesh) return;
    if (o.material.isMeshBasicMaterial) o.material.color.multiply(panelC);
    else o.material.color.copy(wallC);
  });
  const pmrem = new THREE.PMREMGenerator(renderer);
  try {
    const target = await stage.job('env targets', () => {
      pmrem._setSize(256);
      const t = pmrem._allocateTargets();
      t.depthBuffer = true;
      return t;
    });
    await stage.job('env compile', () => {
      const tone = renderer.toneMapping, prev = renderer.getRenderTarget();
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.setRenderTarget(target);
      const done = renderer.compileAsync(room, new THREE.PerspectiveCamera(90, 1, 0.1, 100));
      renderer.setRenderTarget(prev);
      renderer.toneMapping = tone;
      return done;
    });
    await stage.job('env cube', () => pmrem._sceneToCubeUV(room, 0.1, 100, target));
    await stage.job('env blur', () => pmrem._blur(target, 0, 0, sigma));
    await stage.job('env mips', () => { pmrem._applyPMREM(target); pmrem._cleanup(target); });
    return target; // caller disposes the render target
  } finally {
    room.dispose();
    pmrem.dispose();
  }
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

// Smooth 1D noise for flicker and breeze (-1..1).
export function noise1(seed = 1) {
  const n = tileNoise(256, seed);
  return (t) => n(t, 0.5) * 2 - 1;
}
