// An old brass key on a split ring, hung from a marigold leather fob on a small brass rail.
// Real damped pendulum chain (fob, ring, key) with pointer and scroll impulses. Units: centimetres.
import * as THREE from 'three';
import { createStage, warmEnvironment, fbmField, greyTexture, normalFromHeight, canvasTexture, noise1, rng } from './stage.js';

const SUBSTEP = 1 / 240;
const G = 700;                 // cm/s², slightly under real gravity so the swing reads calm
const DAMP = [2.2, 1.6, 1.2];  // fob, ring, key
const COUPLE = 90;             // how hard each link drags its neighbour
const FOB_SIDE_STIFF = 220;    // leather over a rail resists sideways swing
const TWIST = { k: 9, c: 1.1, rest: 0.42 };
const CLINK = { k: 2600, c: 16, threshold: 1.2, kick: 0.9 };
const MAX_ANGLE = 0.9;

const FRAME_FILL = 0.66, SWING_HALF_ANGLE = 0.42, SIDE_MARGIN = 1.08;
const RAIL_Z = 1.6, ROD_R = 0.2, STRAP_T = 0.12, STRAP_W = 1.25, FOLD_R = 0.25, FOB_LEN = 4.2, RIVET_Y = -3.05;
const RING_R = 1.35, RING_WIRE = 0.085, RING_PITCH = 0.19, JUMP_R = 0.42, JUMP_WIRE = 0.07;

// ---------- textures ----------
function brassMaps() {
  const S = 256;
  const n = fbmField(S, 6, 4, 71, 0.55), fine = fbmField(S, 64, 2, 73);
  const rough = new Float32Array(S * S), h = new Float32Array(S * S);
  for (let i = 0; i < S * S; i++) { rough[i] = 0.24 + n[i] * 0.2 + fine[i] * 0.06; h[i] = n[i] * 0.3 + fine[i] * 0.4; }
  return { rough: greyTexture(rough, S), normal: normalFromHeight(h, S, 1.5) };
}

function leatherMaps() {
  const W = 512, H = 128;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#c98a30'; g.fillRect(0, 0, W, H);
  const r = rng(5);
  for (let k = 0; k < 2600; k++) { // pebbled grain tone
    g.fillStyle = `rgba(${r() < 0.5 ? '90,50,10' : '255,220,150'},${0.04 + r() * 0.05})`;
    g.beginPath(); g.arc(r() * W, r() * H, 1 + r() * 3, 0, Math.PI * 2); g.fill();
  }
  const edge = g.createLinearGradient(0, 0, 0, H); // burnished edges darker
  edge.addColorStop(0, 'rgba(70,35,10,.75)'); edge.addColorStop(0.07, 'rgba(70,35,10,0)');
  edge.addColorStop(0.93, 'rgba(70,35,10,0)'); edge.addColorStop(1, 'rgba(70,35,10,.75)');
  g.fillStyle = edge; g.fillRect(0, 0, W, H);
  for (const y of [H * 0.17, H * 0.83]) for (let k = 0; k < 8; k++) { // saddle stitches
    const x = (k + 0.5) * (W / 8);
    g.strokeStyle = 'rgba(60,30,10,.35)'; g.lineWidth = 7; g.lineCap = 'round';
    g.beginPath(); g.moveTo(x - 17, y + 1.5); g.lineTo(x + 17, y + 1.5); g.stroke();
    g.strokeStyle = '#f1e4c8'; g.lineWidth = 5;
    g.beginPath(); g.moveTo(x - 16, y); g.lineTo(x + 16, y); g.stroke();
  }
  const map = canvasTexture(c);
  map.wrapS = THREE.RepeatWrapping;
  const S = 256, grain = fbmField(S, 48, 3, 91, 0.6);
  const normal = normalFromHeight(grain, S, 4);
  return { map, normal };
}

// ---------- geometry ----------
function bowGeometry() {
  const pts = [];
  for (let k = 0; k < 220; k++) {
    const t = (k / 220) * Math.PI * 2;
    const r = 1.12 + 0.44 * Math.pow(Math.abs(Math.cos(1.5 * (t - Math.PI / 2))), 0.7);
    pts.push(new THREE.Vector2(Math.cos(t) * r, Math.sin(t) * r));
  }
  const shape = new THREE.Shape(pts);
  for (const a of [90, 210, 330]) {
    const rad = (a * Math.PI) / 180, hole = new THREE.Path();
    hole.absarc(Math.cos(rad) * 0.92, Math.sin(rad) * 0.92, a === 90 ? 0.3 : 0.24, 0, Math.PI * 2, true);
    shape.holes.push(hole);
  }
  const quat = [];
  for (let k = 0; k < 96; k++) {
    const t = (k / 96) * Math.PI * 2, r = 0.3 + 0.1 * Math.cos(4 * t + Math.PI / 4);
    quat.push(new THREE.Vector2(Math.cos(t) * r, Math.sin(t) * r));
  }
  shape.holes.push(new THREE.Path(quat.reverse()));
  const depth = 0.3;
  const geo = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: true, bevelThickness: 0.07, bevelSize: 0.06, bevelSegments: 4, curveSegments: 24 });
  geo.translate(0, 0, -depth / 2);
  return geo;
}

function shaftGeometry() {
  const p = [[0, -0.7], [0.34, -0.7], [0.36, -1.02], [0.47, -1.08], [0.52, -1.18], [0.47, -1.28], [0.36, -1.33], [0.3, -1.45], [0.3, -1.62],
    [0.39, -1.66], [0.42, -1.74], [0.39, -1.82], [0.3, -1.86], [0.27, -2.0], [0.255, -3.5], [0.255, -5.2], [0.3, -5.26], [0.3, -6.42],
    [0.27, -6.5], [0.2, -6.54], [0, -6.55]];
  return new THREE.LatheGeometry(p.map(([x, y]) => new THREE.Vector2(x, y)), 40);
}

function bitGeometry() {
  const s = new THREE.Shape();
  const o = [[0.15, -5.02], [1.4, -5.02], [1.4, -5.22], [1.02, -5.22], [1.02, -5.36], [1.4, -5.36], [1.4, -5.66], [0.82, -5.66],
    [0.82, -5.78], [1.4, -5.78], [1.4, -6.28], [0.15, -6.28]];
  s.moveTo(o[0][0], o[0][1]); o.slice(1).forEach(([x, y]) => s.lineTo(x, y)); s.closePath();
  const slot = new THREE.Path();
  slot.moveTo(0.48, -5.45); slot.lineTo(0.6, -5.45); slot.lineTo(0.6, -6.0); slot.lineTo(0.48, -6.0); slot.closePath();
  s.holes.push(slot);
  const depth = 0.24;
  const geo = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: true, bevelThickness: 0.035, bevelSize: 0.03, bevelSegments: 2 });
  geo.translate(0, 0, -depth / 2);
  return geo;
}

// Split ring: two turns of wire, a little pitch between them, ends visible.
function splitRingGeometry() {
  class Helix extends THREE.Curve {
    getPoint(t, out = new THREE.Vector3()) {
      const a = -Math.PI * 0.3 + t * Math.PI * 4;
      return out.set(Math.cos(a) * RING_R, Math.sin(a) * RING_R, (t - 0.5) * RING_PITCH);
    }
  }
  return new THREE.TubeGeometry(new Helix(), 360, RING_WIRE, 12, false);
}

function jumpRingGeometry() {
  class Loop extends THREE.Curve {
    getPoint(t, out = new THREE.Vector3()) {
      const a = 0.12 + t * (Math.PI * 2 - 0.24);
      return out.set(0, Math.sin(a) * JUMP_R, Math.cos(a) * JUMP_R);
    }
  }
  return new THREE.TubeGeometry(new Loop(), 80, JUMP_WIRE, 10, false);
}

// Leather band looped over the rail and through the ring, pinched by a rivet. Lies in the YZ plane, width along X.
function fobGeometry() {
  const yw = -FOB_LEN;
  const off = (y) => { // half gap between the two layers
    if (y > RIVET_Y) { const t = (y - RIVET_Y) / -RIVET_Y; return 0.075 + (ROD_R + STRAP_T / 2 - 0.075) * t * t * (3 - 2 * t); }
    const t = (y - RIVET_Y) / (yw - RIVET_Y); return 0.075 + (FOLD_R - 0.075) * t * t * (3 - 2 * t);
  };
  const path = [];
  const topR = ROD_R + STRAP_T / 2;
  for (let k = 0; k <= 16; k++) { const a = (k / 16) * Math.PI; path.push([topR * Math.sin(a), topR * Math.cos(a)]); } // [y, zOffset]
  for (let k = 1; k < 24; k++) { const y = (k / 24) * yw; path.push([y, -off(y)]); }
  for (let k = 0; k <= 16; k++) { const a = Math.PI + (k / 16) * Math.PI; path.push([yw + FOLD_R * Math.sin(a), FOLD_R * Math.cos(a)]); }
  for (let k = 23; k >= 1; k--) { const y = (k / 24) * yw; path.push([y, off(y)]); }
  const curve = new THREE.CatmullRomCurve3(path.map(([y, z]) => new THREE.Vector3(0, y, z)), true, 'centripetal');

  const SEG = 200, hw = STRAP_W / 2, ht = STRAP_T / 2, cr = 0.045;
  const prof = []; // rounded rectangle, [x, n] where n is offset along in-plane normal
  const corners = [[hw - cr, ht - cr, 0], [-hw + cr, ht - cr, Math.PI / 2], [-hw + cr, -ht + cr, Math.PI], [hw - cr, -ht + cr, Math.PI * 1.5]];
  corners.forEach(([cx, cy, a0]) => { for (let k = 0; k <= 3; k++) { const a = a0 + (k / 3) * (Math.PI / 2); prof.push([cx + Math.cos(a) * cr, cy + Math.sin(a) * cr]); } });
  const P = prof.length, pos = [], uv = [], idx = [];
  const len = curve.getLength();
  for (let i = 0; i <= SEG; i++) {
    const t = i / SEG, p = curve.getPointAt(t % 1), T = curve.getTangentAt(t % 1);
    const N = new THREE.Vector3(0, -T.z, T.y).normalize();
    for (let j = 0; j < P; j++) {
      const [x, n] = prof[j];
      pos.push(x, p.y + N.y * n, p.z + N.z * n);
      uv.push((t * len) / 2, (x + hw) / STRAP_W);
    }
  }
  for (let i = 0; i < SEG; i++) for (let j = 0; j < P; j++) {
    const a = i * P + j, b = i * P + ((j + 1) % P), c = a + P, d = b + P;
    idx.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

function rosetteGeometry() {
  const p = [[0, 0], [0.62, 0], [0.64, 0.05], [0.6, 0.12], [0.46, 0.2], [0.3, 0.26], [0.24, 0.3], [0, 0.31]];
  const g = new THREE.LatheGeometry(p.map(([x, y]) => new THREE.Vector2(x, y)), 40);
  g.rotateX(Math.PI / 2);
  return g;
}

// ---------- module ----------
export function mount(container, { reducedMotion = false } = {}) {
  const stage = createStage(container, { reducedMotion, onFrame: frame, onResize: fit });
  const { renderer } = stage;
  renderer.toneMappingExposure = 1.0;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(24, 1, 5, 200);
  stage.scene = scene; stage.camera = camera;

  const env = warmEnvironment(renderer, { panel: 0xfff0d8, wall: 0x9c7f70 });
  stage.disposables.push(env);
  scene.environment = env.texture;
  scene.environmentIntensity = 1.0;

  const key = new THREE.DirectionalLight(0xffcf96, 2.6);
  key.position.set(-16, 20, 28);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -14, right: 14, top: 8, bottom: -22, near: 5, far: 90 });
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.02;
  const fill = new THREE.DirectionalLight(0xa9b8ff, 0.35);
  fill.position.set(18, 4, 10);
  scene.add(key, fill, new THREE.HemisphereLight(0xfff1dc, 0x3a2236, 0.25));

  const bm = brassMaps(), lm = leatherMaps();
  const brass = new THREE.MeshPhysicalMaterial({ color: 0xe8c374, metalness: 1, roughness: 1, roughnessMap: bm.rough, normalMap: bm.normal, normalScale: new THREE.Vector2(0.05, 0.05) });
  const brassBright = brass.clone(); brassBright.roughness = 0.75; brassBright.color.set(0xe2bd72);
  const leather = new THREE.MeshPhysicalMaterial({ color: 0xffffff, map: lm.map, normalMap: lm.normal, normalScale: new THREE.Vector2(0.35, 0.35), roughness: 0.5, sheen: 0.4, sheenColor: 0xffd9a0, sheenRoughness: 0.6, clearcoat: 0.15, clearcoatRoughness: 0.5 });

  const mesh = (geo, mat, parent) => { const m = new THREE.Mesh(geo, mat); m.castShadow = true; m.receiveShadow = true; parent.add(m); return m; };

  // Wall: shadow catcher only, so the key's shadow falls on the page colour.
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), new THREE.ShadowMaterial({ color: 0x24101f, opacity: 0.32 }));
  wall.receiveShadow = true;
  wall.position.set(0, -8, 0);
  scene.add(wall);

  // Brass rail on two posts.
  const root = new THREE.Group(); scene.add(root);
  const rod = mesh(new THREE.CylinderGeometry(ROD_R, ROD_R, 6.4, 32), brass, root); rod.rotation.z = Math.PI / 2; rod.position.set(0, 0, RAIL_Z);
  for (const x of [-3.2, 3.2]) {
    const cap = mesh(new THREE.SphereGeometry(0.3, 32, 16), brass, root); cap.position.set(x * 1.02, 0, RAIL_Z);
    const post = mesh(new THREE.CylinderGeometry(0.16, 0.2, RAIL_Z, 24), brass, root); post.rotation.x = Math.PI / 2; post.position.set(x * 0.85, 0, RAIL_Z / 2);
    const ros = mesh(rosetteGeometry(), brass, root); ros.position.set(x * 0.85, 0, 0);
  }

  // Pendulum chain: fob -> split ring -> jump ring -> key.
  const fob = new THREE.Group(); fob.position.set(0, 0, RAIL_Z); root.add(fob);
  mesh(fobGeometry(), leather, fob);
  const rivetGeo = new THREE.SphereGeometry(0.2, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2);
  for (const s of [1, -1]) { const r = mesh(rivetGeo, brassBright, fob); r.rotation.x = s * Math.PI / 2; r.position.set(0, RIVET_Y, s * (0.075 + STRAP_T / 2)); r.scale.set(1, 0.5, 1); }

  const ringPivot = new THREE.Group(); ringPivot.position.set(0, -FOB_LEN, 0); fob.add(ringPivot);
  const ring = mesh(splitRingGeometry(), brass, ringPivot); ring.position.y = -RING_R;
  const jumpPivot = new THREE.Group(); jumpPivot.position.y = -2 * RING_R; ringPivot.add(jumpPivot);
  const jump = mesh(jumpRingGeometry(), brass, jumpPivot); jump.position.y = -JUMP_R + RING_WIRE;
  const keyPivot = new THREE.Group(); keyPivot.position.y = -2 * JUMP_R + RING_WIRE; jumpPivot.add(keyPivot);
  const keyBody = new THREE.Group(); keyBody.position.y = -0.92 - (0.3 - JUMP_WIRE); keyPivot.add(keyBody);
  mesh(bowGeometry(), brass, keyBody);
  mesh(shaftGeometry(), brass, keyBody);
  mesh(bitGeometry(), brass, keyBody);

  // ---------- physics state: per swing plane (z: side to side, x: toward the wall) ----------
  const L = [FOB_LEN, 2 * RING_R, 4.6];
  const axes = { z: [0, 0, 0].map(() => ({ a: 0, v: 0 })), x: [0, 0, 0].map(() => ({ a: 0, v: 0 })) };
  const twist = { a: TWIST.rest, v: 0 };
  const clink = { a: 0, v: 0, prevRel: 0 };
  const breeze = noise1(17);
  let acc = 0;

  function stepAxis(links, dt, sideStiff) {
    for (let i = 0; i < 3; i++) {
      const l = links[i];
      let f = -(G / L[i]) * Math.sin(l.a) - DAMP[i] * l.v;
      if (i > 0) f += COUPLE * (links[i - 1].a - l.a);
      if (i < 2) f += COUPLE * 0.35 * (links[i + 1].a - l.a);
      if (i === 0) f -= sideStiff * l.a;
      l.v += f * dt;
    }
    for (const l of links) { l.a += l.v * dt; l.a = Math.max(-MAX_ANGLE, Math.min(MAX_ANGLE, l.a)); }
  }

  function step(dt, t) {
    const gust = breeze(t * 0.35) * 0.35;
    axes.z[2].v += gust * dt; axes.x[1].v += breeze(t * 0.27 + 50) * 0.2 * dt;
    stepAxis(axes.z, dt, FOB_SIDE_STIFF);
    stepAxis(axes.x, dt, 0);
    twist.v += (-TWIST.k * (twist.a - TWIST.rest) - TWIST.c * twist.v + axes.z[2].v * 0.6 + breeze(t * 0.21 + 9) * 0.25) * dt;
    twist.a += twist.v * dt;
    // Clink: when the key reverses against the ring fast, the little ring rattles.
    const rel = axes.z[2].v - axes.z[1].v + 0.6 * (axes.x[2].v - axes.x[1].v);
    if (Math.sign(rel) !== Math.sign(clink.prevRel) && Math.abs(clink.prevRel) > CLINK.threshold) clink.v += CLINK.kick * Math.sign(clink.prevRel);
    clink.prevRel = rel;
    clink.v += (-CLINK.k * clink.a - CLINK.c * clink.v) * dt; clink.a += clink.v * dt;
  }

  function pose() {
    const [z0, z1, z2] = axes.z, [x0, x1, x2] = axes.x;
    fob.rotation.set(x0.a, 0, z0.a);
    ringPivot.rotation.set(x1.a - x0.a, clink.a * 0.08, z1.a - z0.a + clink.a * 0.05);
    jumpPivot.rotation.set(0, clink.a * 0.25, 0);
    keyPivot.rotation.set(x2.a - x1.a, twist.a, z2.a - z1.a, 'YXZ');
  }

  // Framing: the rail, fob, ring and key at rest fill FRAME_FILL of the height, centred, with the
  // widest swing (SWING_HALF_ANGLE either side of the rail) kept inside the width.
  const camTarget = new THREE.Vector3(0, -7.4, RAIL_Z), camDir = new THREE.Vector3(0.2, 0.06, 1).normalize();
  let camDist = 60, rest = null;
  const parallax = new THREE.Vector2(), parallaxTarget = new THREE.Vector2();
  function fit(w, h) {
    const aspect = w / h, tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    if (!rest) { root.updateMatrixWorld(true); rest = new THREE.Box3().setFromObject(root); }
    const contentH = rest.max.y - rest.min.y;
    const swingW = 2 * Math.max(rest.max.x, contentH * Math.sin(SWING_HALF_ANGLE)) * SIDE_MARGIN;
    const needH = Math.max(contentH / FRAME_FILL, swingW / aspect);
    camTarget.y = (rest.max.y + rest.min.y) / 2;
    camDist = needH / 2 / tan;
    placeCamera();
  }
  function placeCamera() {
    camera.position.copy(camTarget).addScaledVector(camDir, camDist);
    camera.position.x += parallax.x * 2.2; camera.position.y += parallax.y * 1.2;
    camera.lookAt(camTarget);
  }

  // ---------- input ----------
  let lastMove = null, lastScroll = window.scrollY, lastScrollT = performance.now();
  const onMove = (e) => {
    if (e.pointerType === 'touch') return;
    const r = stage.canvas.getBoundingClientRect(), now = performance.now();
    parallaxTarget.set(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1));
    if (lastMove) {
      const dt = Math.max(8, now - lastMove.t) / 1000;
      const vx = (e.clientX - lastMove.x) / r.width / dt, vy = (e.clientY - lastMove.y) / r.height / dt;
      const near = 1 - Math.min(1, Math.abs(parallaxTarget.x) * 0.6);
      impulse(vx * 0.55 * near, vy * 0.2 * near);
    }
    lastMove = { x: e.clientX, y: e.clientY, t: now };
  };
  const onLeave = () => { lastMove = null; parallaxTarget.set(0, 0); };
  const onScroll = () => {
    const now = performance.now(), dt = Math.max(8, now - lastScrollT) / 1000;
    const v = (window.scrollY - lastScroll) / window.innerHeight / dt;
    lastScroll = window.scrollY; lastScrollT = now;
    if (stage.isAnimating()) impulse(v * 0.12, -v * 0.6);
  };
  const onDown = (e) => { if (e.pointerType === 'touch') impulse(0.9 * (Math.random() < 0.5 ? -1 : 1), 0.4); };
  function impulse(side, depth) {
    if (reducedMotion) return;
    const cap = (v) => Math.max(-3, Math.min(3, v));
    axes.z[0].v += cap(side) * 0.15; axes.z[1].v += cap(side) * 0.6; axes.z[2].v += cap(side) * 1.0;
    axes.x[0].v += cap(depth) * 0.4; axes.x[1].v += cap(depth) * 0.6; axes.x[2].v += cap(depth) * 0.7;
    twist.v += cap(side) * 0.8;
  }
  stage.canvas.addEventListener('pointermove', onMove);
  stage.canvas.addEventListener('pointerleave', onLeave);
  stage.canvas.addEventListener('pointerdown', onDown);
  window.addEventListener('scroll', onScroll, { passive: true });

  function frame(dt, t) {
    acc += dt;
    while (acc >= SUBSTEP) { step(SUBSTEP, t); acc -= SUBSTEP; }
    pose();
    parallax.lerp(parallaxTarget, Math.min(1, dt * 2.5));
    placeCamera();
  }

  // A resting but not dead-straight pose for the static frame.
  axes.z[1].a = 0.04; axes.z[2].a = 0.07; axes.x[2].a = 0.05;
  pose();
  stage.start();

  return {
    destroy() {
      stage.canvas.removeEventListener('pointermove', onMove);
      stage.canvas.removeEventListener('pointerleave', onLeave);
      stage.canvas.removeEventListener('pointerdown', onDown);
      window.removeEventListener('scroll', onScroll);
      stage.dispose();
    },
    setProgress() {},
    poke() { impulse(1.6, 0.5); },
    _tick: (dt) => stage.tick(dt),
  };
}
