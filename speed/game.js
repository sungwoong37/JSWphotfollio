import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const damp = (a, b, k, dt) => lerp(a, b, 1 - Math.exp(-k * dt));

// 시드 고정 난수 (테스트 때 같은 패턴을 다시 보려고)
let seedState = (Date.now() ^ 0x5f3759df) >>> 0;
function rnd() {
  seedState = (seedState + 0x6d2b79f5) | 0;
  let t = Math.imul(seedState ^ (seedState >>> 15), 1 | seedState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const rand = (a, b) => a + rnd() * (b - a);

const qs = new URLSearchParams(location.search);
const AUTO = qs.get('autoplay') === '1';
let reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const coarse = matchMedia('(pointer: coarse)').matches;
const lowEnd = coarse || (navigator.hardwareConcurrency || 8) <= 4;

// 트랙 / 기체 치수 (m)
const TRACK = 10;
const LIMIT = 8.9;
const PW = 1.0;
const ZF = -2.3, ZB = 1.3;
const FAR = -950;
const NEAR = 40;
const BOOST_KMH = 320;
const GRAZE = 1.3;

const baseKmh = (t) => 300 + 820 * (1 - Math.exp(-t / 55)) + 2.2 * t;
const latSpeed = (kmh) => 20 + (kmh / 3.6) * 0.035;
const rowInterval = (d) => lerp(1.15, 0.55, d);

/* ---------- renderer / post ---------- */

const canvas = $('scene');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
} catch (err) {
  $('glNote').hidden = false;
  $('btnStart').disabled = true;
  throw err;
}
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.info.autoReset = false;

const scene = new THREE.Scene();
const HORIZON = new THREE.Color('#ef9c66');
scene.fog = new THREE.Fog(HORIZON, 60, 900);
scene.background = HORIZON;

const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.1, 2600);
camera.position.set(0, 2.3, 6);

const composer = new EffectComposer(
  renderer,
  new THREE.WebGLRenderTarget(innerWidth, innerHeight, { type: THREE.HalfFloatType, samples: lowEnd ? 0 : 4 }),
);
composer.setPixelRatio(1);
composer.setSize(innerWidth, innerHeight);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.42, 0.3, 1.0);
composer.addPass(bloom);

// 방사형 블러 + 색수차 + 비네트 + 충격파 굴절을 한 패스로
const SpeedShader = {
  uniforms: {
    tDiffuse: { value: null },
    uCenter: { value: new THREE.Vector2(0.5, 0.55) },
    uAspect: { value: innerWidth / innerHeight },
    uBlur: { value: 0 },
    uCA: { value: 0 },
    uVig: { value: 0.35 },
    uVigR: { value: 0.55 },
    uShock: { value: 0 },
    uShockAmt: { value: 0 },
    uShockC: { value: new THREE.Vector2(0.5, 0.4) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uCenter, uShockC;
    uniform float uAspect, uBlur, uCA, uVig, uVigR, uShock, uShockAmt;
    varying vec2 vUv;
    void main() {
      vec2 uv = vUv;
      if (uShockAmt > 0.001) {
        vec2 sd = (uv - uShockC) * vec2(uAspect, 1.0);
        float sr = length(sd);
        float band = (sr - uShock) / 0.07;
        float w = exp(-band * band) * uShockAmt;
        uv -= sd / max(sr, 1e-4) * vec2(1.0 / uAspect, 1.0) * w * 0.03;
      }
      vec2 d = uv - uCenter;
      float r = length(d * vec2(uAspect, 1.0));
      float edge = smoothstep(0.1, 0.75, r);
      float amt = uBlur * edge;
      vec3 col;
      if (uCA > 0.0005) {
        vec2 ca = d * uCA * edge;
        vec3 acc = vec3(0.0);
        for (int i = 0; i < 9; i++) {
          vec2 o = uv - d * amt * (float(i) / 8.0);
          acc.r += texture2D(tDiffuse, o - ca).r;
          acc.g += texture2D(tDiffuse, o).g;
          acc.b += texture2D(tDiffuse, o + ca).b;
        }
        col = acc / 9.0;
      } else if (amt > 0.0005) {
        vec3 acc = vec3(0.0);
        for (int i = 0; i < 9; i++) acc += texture2D(tDiffuse, uv - d * amt * (float(i) / 8.0)).rgb;
        col = acc / 9.0;
      } else {
        col = texture2D(tDiffuse, uv).rgb;
      }
      float v = smoothstep(uVigR, uVigR + 0.7, r);
      col *= 1.0 - v * uVig;
      gl_FragColor = vec4(col, 1.0);
    }`,
};
const speedPass = new ShaderPass(SpeedShader);
composer.addPass(speedPass);
composer.addPass(new OutputPass());
const SU = speedPass.uniforms;

/* ---------- sky / light ---------- */

const SUN_DIR = new THREE.Vector3(0.22, 0.05, -1).normalize();
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(2000, 32, 16),
  new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      top: { value: new THREE.Color('#2b1d3c') },
      mid: { value: new THREE.Color('#b44a3e') },
      hor: { value: HORIZON },
      sunCol: { value: new THREE.Color('#ffd9a0') },
      sunDir: { value: SUN_DIR },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform vec3 top, mid, hor, sunCol, sunDir;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir + vec3(1e-5));
        float h = d.y;
        vec3 c = mix(hor, mid, smoothstep(0.0, 0.16, h));
        c = mix(c, top, smoothstep(0.12, 0.55, h));
        float s = max(dot(d, sunDir), 0.0);
        float s2 = s * s, s4 = s2 * s2, s8 = s4 * s4, s32 = s8 * s8 * s8 * s8;
        c += sunCol * (s8 * 0.18 + s32 * 0.35);
        c += sunCol * smoothstep(0.9993, 0.9996, s) * 3.0;
        gl_FragColor = vec4(c, 1.0);
      }`,
  }),
);
sky.renderOrder = -1;
scene.add(sky);

scene.add(new THREE.HemisphereLight(0xffd0a6, 0x56291f, 1.15));
const sun = new THREE.DirectionalLight(0xffb27a, 2.7);
const SUN_LIGHT = new THREE.Vector3(0.45, 0.55, -1).normalize();
sun.target.position.set(0, 0, -110);
sun.position.copy(sun.target.position).addScaledVector(SUN_LIGHT, 320);
sun.castShadow = true;
sun.shadow.mapSize.set(lowEnd ? 1024 : 2048, lowEnd ? 1024 : 2048);
Object.assign(sun.shadow.camera, { left: -90, right: 90, top: 120, bottom: -120, near: 1, far: 700 });
sun.shadow.bias = -0.0006;
sun.shadow.normalBias = 0.04;
scene.add(sun, sun.target);
const rim = new THREE.DirectionalLight(0x9db8ff, 0.55);
rim.position.set(-0.4, 0.6, 1);
scene.add(rim);

/* ---------- ground / track ---------- */

function canvasTex(w, h, draw, rx, ry) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  t.repeat.set(rx, ry);
  return t;
}

const GROUND_LEN = 2600;
const sandTex = canvasTex(256, 512, (g, w, h) => {
  g.fillStyle = '#c77b4b'; g.fillRect(0, 0, w, h);
  for (let i = 0; i < 80; i++) {
    g.fillStyle = rnd() < 0.5 ? 'rgba(122,56,32,0.32)' : 'rgba(240,172,120,0.3)';
    g.fillRect(0, rnd() * h, w, rand(1, 7));
  }
  for (let i = 0; i < 3000; i++) {
    g.fillStyle = `rgba(70,28,16,${(rnd() * 0.25).toFixed(2)})`;
    g.fillRect(rnd() * w, rnd() * h, 2, 2);
  }
}, 6, GROUND_LEN / 60);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(600, GROUND_LEN), new THREE.MeshLambertMaterial({ map: sandTex }));
ground.rotation.x = -Math.PI / 2;
ground.position.set(0, -0.02, NEAR - GROUND_LEN / 2);
ground.receiveShadow = true;
scene.add(ground);

const TRACK_TILE = 32;
const trackTex = canvasTex(256, 512, (g, w, h) => {
  g.fillStyle = '#4b3f3d'; g.fillRect(0, 0, w, h);
  for (let i = 0; i < 2500; i++) {
    g.fillStyle = rnd() < 0.5 ? 'rgba(0,0,0,0.25)' : 'rgba(255,230,210,0.06)';
    g.fillRect(rnd() * w, rnd() * h, 2, 2);
  }
  for (let y = 0; y < h; y += h / 4) { g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(0, y, w, 3); }
  g.fillStyle = '#efe2c8';
  g.fillRect(6, 0, 7, h); g.fillRect(w - 13, 0, 7, h);
  for (const x of [w / 3, (2 * w) / 3]) g.fillRect(x - 3, 0, 6, h * 0.42);
  g.fillStyle = '#c8321e';
  for (let y = 0; y < h; y += 64) { g.fillRect(0, y, 6, 32); g.fillRect(w - 6, y, 6, 32); }
}, 1, GROUND_LEN / TRACK_TILE);
const track = new THREE.Mesh(new THREE.PlaneGeometry(TRACK * 2 + 2.6, GROUND_LEN), new THREE.MeshLambertMaterial({ map: trackTex }));
track.rotation.x = -Math.PI / 2;
track.position.set(0, 0, NEAR - GROUND_LEN / 2);
track.receiveShadow = true;
scene.add(track);

/* ---------- instanced helpers ---------- */

const unitBox = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
const unitBoxC = new THREE.BoxGeometry(1, 1, 1);

function instanced(geo, mat, max, { shadow = false, color = false } = {}) {
  const m = new THREE.InstancedMesh(geo, mat, max);
  m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  m.frustumCulled = false;
  m.count = 0;
  if (color) {
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(max * 3), 3);
    m.instanceColor.setUsage(THREE.DynamicDrawUsage);
  }
  if (shadow) { m.castShadow = true; m.receiveShadow = true; }
  scene.add(m);
  return m;
}
function put(m, i, x, y, z, sx, sy, sz) {
  const e = m.instanceMatrix.array, o = i * 16;
  e[o] = sx; e[o + 1] = 0; e[o + 2] = 0; e[o + 3] = 0;
  e[o + 4] = 0; e[o + 5] = sy; e[o + 6] = 0; e[o + 7] = 0;
  e[o + 8] = 0; e[o + 9] = 0; e[o + 10] = sz; e[o + 11] = 0;
  e[o + 12] = x; e[o + 13] = y; e[o + 14] = z; e[o + 15] = 1;
}
function tint(m, i, c) {
  const a = m.instanceColor.array, o = i * 3;
  a[o] = c.r; a[o + 1] = c.g; a[o + 2] = c.b;
}
function finish(m, n) {
  m.count = n;
  m.instanceMatrix.needsUpdate = true;
  if (m.instanceColor) m.instanceColor.needsUpdate = true;
}

// 월드 좌표 기준 사선 경고 줄무늬
function hazardStripes(mat, scale) {
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vW;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec4 wq = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          wq = instanceMatrix * wq;
        #endif
        vW = (modelMatrix * wq).xyz;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vW;')
      .replace('vec4 diffuseColor = vec4( diffuse, opacity );',
        `float st = step(0.5, fract((vW.x + vW.y) * ${scale.toFixed(2)}));
        vec4 diffuseColor = vec4(mix(diffuse, vec3(0.012, 0.01, 0.009), st), opacity);`);
  };
  return mat;
}

/* ---------- canyon ---------- */

const rockMat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });
const ROCK_GROUPS = [
  { side: -1, inner: [13.5, 18], w: [6, 16], d: [12, 30], h: [14, 48], step: [9, 20] },
  { side: 1, inner: [14, 19], w: [6, 14], d: [10, 26], h: [3, 12], step: [10, 22] },
  { side: -1, inner: [30, 48], w: [18, 40], d: [30, 70], h: [45, 120], step: [26, 50] },
  { side: 1, inner: [28, 46], w: [18, 40], d: [30, 70], h: [24, 70], step: [26, 50] },
];
const ROCK_COLORS = ['#9a4a32', '#8a3f2c', '#a85a3a', '#7a3626', '#b0603d'].map((c) => new THREE.Color(c));
const rocks = [];
for (const g of ROCK_GROUPS) {
  g.frontier = NEAR + 10;
  while (g.frontier > FAR - 220) {
    const r = { g, x: 0, z: 0, w: 0, h: 0, d: 0, tw: 0, th: 0, tx: 0, c: 0 };
    placeRock(r);
    rocks.push(r);
  }
}
function placeRock(r) {
  const g = r.g;
  g.frontier -= rand(g.step[0], g.step[1]);
  r.w = rand(g.w[0], g.w[1]);
  r.d = rand(g.d[0], g.d[1]);
  r.h = rand(g.h[0], g.h[1]);
  r.x = g.side * (rand(g.inner[0], g.inner[1]) + r.w / 2);
  r.z = g.frontier;
  r.tw = r.w * rand(0.4, 0.75);
  r.th = r.h * rand(0.12, 0.4);
  r.tx = g.side * (r.w - r.tw) * 0.5 * rand(0.2, 1);
}
const rockMesh = instanced(unitBox, rockMat, rocks.length * 2, { shadow: true, color: true });
rocks.forEach((r, i) => {
  const c = ROCK_COLORS[(rnd() * ROCK_COLORS.length) | 0];
  tint(rockMesh, i * 2, c);
  tint(rockMesh, i * 2 + 1, c.clone().multiplyScalar(1.12));
});

/* ---------- trackside posts, lamps, arches ---------- */

const POST_SP = 12, POST_N = Math.ceil((NEAR - FAR + 120) / POST_SP);
const ARCH_SP = 120, ARCH_N = Math.ceil((NEAR - FAR + 120) / ARCH_SP);
const structMesh = instanced(unitBox, new THREE.MeshLambertMaterial({ color: 0x2a2326 }), POST_N * 2 + ARCH_N * 3, { shadow: true });
const lampMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 2.7, 3.0) });
const lampMesh = instanced(unitBoxC, lampMat, POST_N * 2 + ARCH_N);
let postPhase = 0, archPhase = 0;

/* ---------- obstacles & pads ---------- */

const bodyMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
const OBS_MAX = 320;
const obsMesh = instanced(unitBox, bodyMat, OBS_MAX, { shadow: true, color: true });
const capMat = hazardStripes(new THREE.MeshBasicMaterial({ color: 0xf0e2c6 }), 0.9);
const capMesh = instanced(unitBox, capMat, OBS_MAX * 2);
const seamMesh = instanced(unitBoxC, new THREE.MeshBasicMaterial({ color: new THREE.Color(3.0, 1.2, 0.45) }), OBS_MAX);
const padMesh = instanced(unitBoxC, new THREE.MeshBasicMaterial({ color: new THREE.Color(1.1, 2.2, 3.2) }), 64);
const WALL_C = new THREE.Color('#3b3236'), PILLAR_C = new THREE.Color('#1e1a1d'), BEAM_C = new THREE.Color('#2a2326');

const rows = [];
const rowPool = [];
function newRow() {
  let r = rowPool.pop();
  if (!r) {
    r = { items: [], n: 0, gaps: [], z: 0, d: 3, minGap: 99, side: 1, judged: false, pad: false, padX: 0, padHit: false };
    for (let i = 0; i < 26; i++) r.items.push({ x: 0, w: 0, h: 0, y0: 0, solid: true, kind: 0 });
  }
  r.n = 0; r.gaps.length = 0; r.open = false; r.minGap = 99; r.judged = false; r.pad = false; r.padHit = false;
  return r;
}
function block(r, x0, x1, h, kind = 0, y0 = 0, solid = true) {
  if (x1 - x0 < 0.3 || r.n >= r.items.length) return;
  const it = r.items[r.n++];
  it.x = (x0 + x1) / 2; it.w = x1 - x0; it.h = h; it.y0 = y0; it.solid = solid; it.kind = kind;
}
function pillars(r, a, b) {
  let x = a;
  while (x < b - 0.3) {
    let w = rand(1.4, 3.2);
    if (x + w > b) w = b - x;
    block(r, x, x + w, rand(4, 15), 1);
    x += w + rand(0.3, 1.2);
  }
}

let cursorZ = -200, pathC = 0, lastGaps = [0], rowCount = 0, seq = null;

function spawnRows() {
  while (cursorZ > FAR) {
    const kmh = baseKmh(runT);
    const d = clamp((kmh - 300) / 900, 0, 1);
    let interval = rowInterval(d);
    if (seq) interval *= 0.85;
    cursorZ -= (kmh / 3.6) * interval;
    makeRow(cursorZ, d, interval, kmh);
  }
}

function makeRow(z, d, interval, kmh) {
  const r = newRow();
  r.z = z;
  const reach = latSpeed(kmh) * interval * 0.55;
  let G = lerp(7, 4.4, d) * rand(1, 1.12);
  if (rowCount < 2) G = 8;
  const lo = -TRACK + G / 2 + 0.4, hi = TRACK - G / 2 - 0.4;
  let a = lo, b = hi;
  for (const g of lastGaps) { a = Math.max(a, g - reach); b = Math.min(b, g + reach); }
  if (a > b) { a = clamp(pathC - reach, lo, hi); b = clamp(pathC + reach, lo, hi); }

  let kind;
  const roll = rnd();
  if (seq) kind = 'slalom';
  else if (rowCount < 3) kind = 'wall';
  else if (d > 0.2 && roll < 0.09) { seq = { left: 3 + ((rnd() * 3) | 0), side: rnd() < 0.5 ? -1 : 1 }; kind = 'slalom'; }
  else if (roll < 0.34) kind = 'wall';
  else if (roll < 0.62) kind = 'forest';
  else if (roll < 0.8 && d > 0.1) kind = 'split';
  else kind = 'slab';

  let c = rand(a, b);
  if (kind === 'slalom') {
    c = clamp(seq.side * Math.min(reach * 0.45, hi), a, b);
    seq.side *= -1;
    if (--seq.left <= 0) seq = null;
    kind = 'wall';
  }

  if (kind === 'split') {
    let dir = rnd() < 0.5 ? -1 : 1;
    let c2 = c + dir * rand(G + 1.6, Math.max(G + 1.8, reach * 0.9));
    if (c2 < lo || c2 > hi) { dir = -dir; c2 = c + dir * rand(G + 1.6, Math.max(G + 1.8, reach * 0.9)); }
    if (c2 < lo || c2 > hi) kind = 'wall';
    else {
      r.d = 3;
      const g1 = Math.min(c, c2), g2 = Math.max(c, c2);
      block(r, -TRACK - 1.5, g1 - G / 2, rand(2.6, 5));
      block(r, g1 + G / 2, g2 - G / 2, rand(3, 9), 1);
      block(r, g2 + G / 2, TRACK + 1.5, rand(2.6, 5));
      r.gaps.push(c, c2);
    }
  }
  if (kind === 'wall') {
    r.d = rand(2.5, 3.5);
    const gate = rnd() < 0.35;
    const h = gate ? 7.6 : rand(2.6, 4.8);
    block(r, -TRACK - 1.5, c - G / 2, h);
    block(r, c + G / 2, TRACK + 1.5, h);
    if (gate) block(r, -TRACK - 1.5, TRACK + 1.5, 1.3, 2, 7.6, false);
    r.gaps.push(c);
  } else if (kind === 'forest') {
    r.d = rand(2, 3.4);
    pillars(r, -TRACK - 1.5, c - G / 2);
    pillars(r, c + G / 2, TRACK + 1.5);
    r.gaps.push(c);
  } else if (kind === 'slab') {
    r.d = rand(3, 6);
    const h = rand(5, 10);
    if (c >= 0) { block(r, -TRACK - 1.5, c - G / 2, h, 1); r.gaps.push(c - G / 2 + PW + 0.2, LIMIT); }
    else { block(r, c + G / 2, TRACK + 1.5, h, 1); r.gaps.push(-LIMIT, c + G / 2 - PW - 0.2); }
    r.open = true;
  }

  if (rowCount % 6 === 4) { r.pad = true; r.padX = c; }
  pathC = c;
  lastGaps.length = 0;
  for (const g of r.gaps) lastGaps.push(g);
  rowCount++;
  rows.push(r);
}

/* ---------- craft ---------- */

const craft = new THREE.Group();
scene.add(craft);
const M = {
  hull: new THREE.MeshStandardMaterial({ color: 0xece5d8, roughness: 0.45, metalness: 0.1 }),
  red: new THREE.MeshStandardMaterial({ color: 0xc8321e, roughness: 0.5, metalness: 0.05 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x1c1a1e, roughness: 0.6, metalness: 0.5 }),
  glass: new THREE.MeshStandardMaterial({ color: 0x1a2a38, roughness: 0.12, metalness: 0.8 }),
  glow: new THREE.MeshBasicMaterial({ color: new THREE.Color(1.6, 3.2, 4.2) }),
};
function shapeOf(pts) {
  const s = new THREE.Shape();
  s.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]);
  s.closePath();
  return s;
}
// 평면도 윤곽을 위로 밀어 올린다 (y=앞쪽 → -z)
function plate(pts, depth, bevel = 0.06) {
  const g = new THREE.ExtrudeGeometry(shapeOf(pts), { depth, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2 });
  g.rotateX(-Math.PI / 2);
  return g;
}
function part(geo, mat, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  craft.add(m);
  return m;
}
part(plate([[0, 2.6], [0.34, 2.1], [0.74, 0.5], [0.8, -1.1], [0.6, -1.45], [-0.6, -1.45], [-0.8, -1.1], [-0.74, 0.5], [-0.34, 2.1]], 0.3), M.hull, 0, 0.3, 0);
part(plate([[0, 1.9], [0.3, 0.9], [0.34, -1.3], [-0.34, -1.3], [-0.3, 0.9]], 0.14, 0.04), M.red, 0, 0.66, 0);
part(plate([[0.7, 0.5], [1.55, -0.7], [1.5, -1.0], [0.7, -0.9]], 0.05, 0.03), M.hull, 0, 0.42, 0);
part(plate([[-0.7, 0.5], [-0.7, -0.9], [-1.5, -1.0], [-1.55, -0.7]], 0.05, 0.03), M.hull, 0, 0.42, 0);
const canopy = part(new THREE.SphereGeometry(1, 20, 12), M.glass, 0, 0.78, -0.55);
canopy.scale.set(0.3, 0.22, 0.8);
for (const sx of [-1, 1]) {
  const pod = part(new THREE.CylinderGeometry(0.26, 0.3, 2.1, 14).rotateX(Math.PI / 2), M.dark, sx * 0.98, 0.42, 0.25);
  pod.castShadow = true;
  part(new THREE.CylinderGeometry(0.33, 0.33, 0.16, 16, 1, true).rotateX(Math.PI / 2), M.red, sx * 0.98, 0.42, 1.25);
  part(new THREE.CircleGeometry(0.24, 16), M.glow, sx * 0.98, 0.42, 1.31);
  const fin = part(plate([[0, 0], [0.08, 0], [0.08, -0.7], [0, -0.85]], 0.5, 0), M.red, sx * 0.55, 0.62, 0.45);
  fin.rotation.z = sx * -0.25;
  part(new THREE.BoxGeometry(0.06, 0.04, 1.6), M.dark, sx * 0.42, 0.7, -0.2);
}
part(new THREE.CylinderGeometry(0.24, 0.3, 0.22, 14, 1, true).rotateX(Math.PI / 2), M.dark, 0, 0.5, 1.5);
part(new THREE.CircleGeometry(0.2, 14), M.glow, 0, 0.5, 1.58);

// 바닥 반사광 (점광원 대신 카드)
const glowCard = new THREE.Mesh(
  new THREE.PlaneGeometry(3.4, 5),
  new THREE.MeshBasicMaterial({
    map: canvasTex(64, 64, (g, w, h) => {
      const gr = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
      gr.addColorStop(0, 'rgba(160,220,255,0.9)');
      gr.addColorStop(1, 'rgba(160,220,255,0)');
      g.fillStyle = gr; g.fillRect(0, 0, w, h);
    }, 1, 1),
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
  }),
);
glowCard.rotation.x = -Math.PI / 2;
glowCard.position.set(0, 0.03, 0.6);
scene.add(glowCard);

const flameMat = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  uniforms: { uCore: { value: new THREE.Color(3.2, 3.6, 4.0) }, uEdge: { value: new THREE.Color(0.2, 0.6, 2.2) }, uAlpha: { value: 1 } },
  vertexShader: /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
  fragmentShader: /* glsl */ `
    uniform vec3 uCore, uEdge; uniform float uAlpha; varying vec2 vUv;
    void main(){ float t = clamp(vUv.y, 0.0, 1.0); float a = (1.0 - t); a *= a; gl_FragColor = vec4(mix(uCore, uEdge, t), a * uAlpha); }`,
});
const flameGeo = new THREE.ConeGeometry(1, 1, 14, 1, true).rotateX(Math.PI / 2).translate(0, 0, 0.5);
const flames = [];
for (const [x, y, z, r] of [[-0.98, 0.42, 1.3, 0.2], [0.98, 0.42, 1.3, 0.2], [0, 0.5, 1.56, 0.17]]) {
  const f = new THREE.Mesh(flameGeo, flameMat);
  f.position.set(x, y, z);
  f.userData.r = r;
  craft.add(f);
  flames.push(f);
}

const trailMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
const trails = [-1.52, 1.52].map((x) => {
  const t = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1).translate(0, 0, 0.5), trailMat);
  t.position.set(x, 0.44, -0.8);
  craft.add(t);
  return t;
});

/* ---------- fx particles ---------- */

const LINES = 240;
const lineMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.95, 0.92, 0.88), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
const lineMesh = instanced(unitBoxC, lineMat, LINES);
const lines = [];
function seedLine(l, zFar) {
  const ang = rand(0, Math.PI * 2), rad = rand(3, 13);
  l.x = Math.cos(ang) * rad;
  l.y = Math.max(0.15, 1.6 + Math.sin(ang) * rad * 0.6);
  l.z = zFar ? rand(-320, -240) : rand(-320, 10);
  l.t = rand(0.012, 0.035);
}
for (let i = 0; i < LINES; i++) { const l = {}; seedLine(l, false); lines.push(l); }

const SPARKS = 90;
const sparkMesh = instanced(unitBoxC, new THREE.MeshBasicMaterial({ color: new THREE.Color(3.2, 1.7, 0.6), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }), SPARKS);
const sparks = [];
for (let i = 0; i < SPARKS; i++) sparks.push({ x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0 });
let sparkHead = 0;
function emitSpark(x, y, z, side) {
  const s = sparks[sparkHead];
  sparkHead = (sparkHead + 1) % SPARKS;
  s.x = x; s.y = y; s.z = z;
  s.vx = side * rand(3, 12); s.vy = rand(1, 7); s.vz = rand(10, 40);
  s.life = rand(0.18, 0.4);
}

const DEBRIS = 18;
const debrisMesh = new THREE.InstancedMesh(unitBoxC, new THREE.MeshStandardMaterial({ roughness: 0.5 }), DEBRIS);
debrisMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
debrisMesh.frustumCulled = false;
debrisMesh.visible = false;
debrisMesh.castShadow = true;
scene.add(debrisMesh);
const debris = [];
const DEBRIS_C = [0xece5d8, 0xc8321e, 0x1c1a1e].map((c) => new THREE.Color(c));
for (let i = 0; i < DEBRIS; i++) {
  debris.push({ p: new THREE.Vector3(), v: new THREE.Vector3(), r: new THREE.Euler(), w: new THREE.Vector3(), s: new THREE.Vector3() });
  debrisMesh.setColorAt(i, DEBRIS_C[i % 3]);
}
const dummy = new THREE.Object3D();

// 음속 돌파 링: 앞으로 벌어지는 원뿔 껍질
const shockMat = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  uniforms: { uA: { value: 0 }, uCol: { value: new THREE.Color(1.1, 1.35, 1.7) } },
  vertexShader: /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
  fragmentShader: /* glsl */ `
    uniform float uA; uniform vec3 uCol; varying vec2 vUv;
    void main(){ float e = 1.0 - abs(vUv.y * 2.0 - 1.0); e = e * e * e; gl_FragColor = vec4(uCol, e * uA); }`,
});
const shocks = [0, 1].map(() => {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(1, 0.55, 1.1, 48, 1, true).rotateX(Math.PI / 2), shockMat.clone());
  m.visible = false;
  m.userData.t = 1;
  scene.add(m);
  return m;
});
let shockHead = 0, screenShock = 1, screenShockAmt = 0;
function fireShock(big) {
  const m = shocks[shockHead];
  shockHead = (shockHead + 1) % shocks.length;
  m.userData.t = 0;
  m.userData.big = big ? 1.6 : 1;
  m.visible = true;
  screenShock = 0;
  screenShockAmt = (big ? 1 : 0.7) * (reduced ? 0.3 : 1);
}

/* ---------- audio ---------- */

const audio = {
  ctx: null, muted: false,
  init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const c = (this.ctx = new AC());
    this.master = c.createGain();
    this.master.gain.value = this.muted ? 0 : 0.7;
    this.master.connect(c.destination);
    const len = c.sampleRate * 2;
    this.noise = c.createBuffer(1, len, c.sampleRate);
    const ch = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;

    this.lp = c.createBiquadFilter();
    this.lp.type = 'lowpass'; this.lp.frequency.value = 500; this.lp.Q.value = 5;
    this.eng = c.createGain(); this.eng.gain.value = 0;
    this.lp.connect(this.eng).connect(this.master);
    this.oscs = [['sawtooth', 1, 0], ['sawtooth', 1.007, 0], ['square', 0.5, 0]].map(([type, mul]) => {
      const o = c.createOscillator();
      o.type = type; o.frequency.value = 80 * mul; o.connect(this.lp); o.start();
      o.mul = mul;
      return o;
    });
    const n = c.createBufferSource();
    n.buffer = this.noise; n.loop = true;
    this.bp = c.createBiquadFilter();
    this.bp.type = 'bandpass'; this.bp.frequency.value = 600; this.bp.Q.value = 0.6;
    this.wlp = c.createBiquadFilter();
    this.wlp.type = 'lowpass'; this.wlp.frequency.value = 1200;
    this.wind = c.createGain(); this.wind.gain.value = 0;
    n.connect(this.bp).connect(this.wlp).connect(this.wind).connect(this.master);
    n.start();
    this.jump = 1;
  },
  update(kmh, boost, level, dt) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.jump = damp(this.jump, 1, 3, dt);
    const f = (46 + kmh * 0.105 + boost * 22) * this.jump;
    for (const o of this.oscs) o.frequency.setTargetAtTime(f * o.mul, t, 0.04);
    this.lp.frequency.setTargetAtTime(380 + kmh * 2 + boost * 1600, t, 0.05);
    this.eng.gain.setTargetAtTime(0.13 * level, t, 0.08);
    const k = clamp((kmh - 150) / 1100, 0, 1.3);
    this.wind.gain.setTargetAtTime((k * 0.42 + boost * 0.12) * level, t, 0.08);
    this.bp.frequency.setTargetAtTime(400 + kmh * 1.8 + boost * 600, t, 0.08);
    this.wlp.frequency.setTargetAtTime(900 + kmh * 4 + boost * 2000, t, 0.08);
  },
  noiseHit(dur, type, f0, f1, gain, q = 1) {
    if (!this.ctx) return;
    const c = this.ctx, t = c.currentTime;
    const s = c.createBufferSource();
    s.buffer = this.noise;
    s.playbackRate.value = 1 + (rnd() - 0.5) * 0.12;
    const f = c.createBiquadFilter();
    f.type = type; f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(this.master);
    s.start(t, rnd() * 1.5);
    s.stop(t + dur + 0.05);
  },
  tone(type, f0, f1, dur, gain, delay = 0) {
    if (!this.ctx) return;
    const c = this.ctx, t = c.currentTime + delay;
    const o = c.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.master);
    o.start(t); o.stop(t + dur + 0.05);
  },
  whoosh(s = 1) { this.noiseHit(0.35, 'bandpass', 3200, 380, 0.5 * s, 1.4); },
  boost() { this.jump = 1.35; this.noiseHit(0.6, 'bandpass', 300, 2600, 0.45, 0.9); this.tone('sawtooth', 90, 45, 0.35, 0.12); },
  boom() { this.noiseHit(0.9, 'lowpass', 2400, 120, 0.8, 0.7); this.tone('sine', 70, 32, 0.7, 0.5); },
  pad() { this.tone('triangle', 520, 1040, 0.16, 0.18); this.tone('triangle', 780, 1560, 0.16, 0.14, 0.07); },
  tier() { this.tone('square', 660, 660, 0.09, 0.08); this.tone('square', 990, 990, 0.12, 0.08, 0.09); },
  crash() {
    this.noiseHit(1.4, 'lowpass', 5000, 90, 1.0, 0.8);
    this.noiseHit(0.25, 'highpass', 6000, 2000, 0.5, 0.7);
    this.tone('sine', 90, 28, 0.9, 0.7);
  },
  setMuted(m) {
    this.muted = m;
    if (this.ctx) this.master.gain.setTargetAtTime(m ? 0 : 0.7, this.ctx.currentTime, 0.03);
  },
  suspend() { if (this.ctx && this.ctx.state === 'running') this.ctx.suspend(); },
  resume() { if (this.ctx && this.ctx.state !== 'running') this.ctx.resume(); },
};

/* ---------- 2D overlay (edge speed lines) ---------- */

const fx = $('fx');
const fxc = fx.getContext('2d');
const streaks = [];
for (let i = 0; i < 110; i++) streaks.push({ a: rand(0, Math.PI * 2), r: rand(0.5, 1.2), v: rand(0.6, 1.4), len: rand(0.05, 0.16), on: rnd() });
function sizeFx() {
  fx.width = Math.round(innerWidth * 0.75);
  fx.height = Math.round(innerHeight * 0.75);
}
sizeFx();
const vp = new THREE.Vector3();
function drawFx(dt, inten, split) {
  const w = fx.width, h = fx.height;
  fxc.clearRect(0, 0, w, h);
  if (inten < 0.02) return;
  vp.set(camState.x, 1.2, -400).project(camera);
  const cx = (vp.x * 0.5 + 0.5) * w, cy = (-vp.y * 0.5 + 0.5) * h;
  const R = Math.hypot(w, h) * 0.55;
  const density = clamp(inten, 0, 1);
  const pass = (color, off) => {
    fxc.strokeStyle = color;
    fxc.beginPath();
    for (const s of streaks) {
      if (s.on > density) continue;
      const r0 = s.r * R, r1 = (s.r + s.len * (0.6 + inten)) * R;
      const ca = Math.cos(s.a), sa = Math.sin(s.a);
      fxc.moveTo(cx + ca * (r0 + off), cy + sa * (r0 + off));
      fxc.lineTo(cx + ca * (r1 + off), cy + sa * (r1 + off));
    }
    fxc.stroke();
  };
  for (const s of streaks) {
    s.r += dt * s.v * (0.9 + inten * 2.6);
    if (s.r > 1.25) { s.r = rand(0.45, 0.7); s.a = rand(0, Math.PI * 2); }
  }
  fxc.lineWidth = 1.2 + inten * 1.4;
  fxc.globalAlpha = clamp(inten * 0.4, 0, 0.5);
  if (split > 0.05) {
    pass('rgba(255,70,50,1)', -4 * split);
    pass('rgba(80,210,255,1)', 4 * split);
  }
  pass('rgba(255,244,228,1)', 0);
  fxc.globalAlpha = 1;
}

/* ---------- state ---------- */

let state = 'title';
let runT = 0, dist = 0, kmh = 240, topKmh = 0, nearCount = 0, streak = 0, streakT = 0;
let px = 0, vx = 0, playerZ = 0, gauge = 0.35, boostAmt = 0, boosting = false, boostHeld = false;
let slowT = 0, hitstop = 0, dyingT = 0, flashA = 0, tierIdx = 0, prevKmhShown = -1;
let paused4shot = false;
const TIERS = [[500, '가속'], [800, '고속'], [1000, '한계'], [1225, '음속 돌파']];

const camState = { x: 0, fov: 65, trauma: 0, punch: 0, t: 0, back: 7.6 };
const keys = new Set();
const touchSteer = new Map();
let touchBoost = false;

function best() {
  try { return JSON.parse(localStorage.getItem('graze.best') || 'null') || { dist: 0, kmh: 0 }; } catch { return { dist: 0, kmh: 0 }; }
}
function saveBest(b) { try { localStorage.setItem('graze.best', JSON.stringify(b)); } catch { /* 저장 불가 무시 */ } }
const fmt = (n) => Math.round(n).toLocaleString('ko-KR');

function showBestTitle() {
  const b = best();
  $('bestTitle').textContent = b.dist > 0 ? `최고 기록 ${fmt(b.dist)} m · ${fmt(b.kmh)} km/h` : '아직 기록 없음';
}
showBestTitle();
try { if (localStorage.getItem('graze.mute') === '1') setMute(true); } catch { /* 무시 */ }

function show(id) {
  for (const s of ['scrTitle', 'scrPause', 'scrOver']) $(s).hidden = s !== id;
  $('hud').hidden = !(state === 'play' || state === 'pause' || state === 'dying');
  $('btnPause').hidden = state !== 'play';
  $('btnBoost').classList.toggle('show', state === 'play');
}

function clearRows() {
  while (rows.length) rowPool.push(rows.pop());
}

function reset() {
  clearRows();
  cursorZ = -200; pathC = 0; lastGaps = [0]; rowCount = 0; seq = null;
  runT = AUTO && qs.has('warp') ? parseFloat(qs.get('warp')) || 0 : 0;
  dist = 0; topKmh = 0; nearCount = 0; streak = 0; streakT = 0;
  px = 0; vx = 0; playerZ = 0; gauge = 0.35; boostAmt = 0; boosting = false;
  slowT = 0; hitstop = 0; dyingT = 0; tierIdx = 0;
  while (tierIdx < TIERS.length && baseKmh(runT) >= TIERS[tierIdx][0]) tierIdx++;
  kmh = baseKmh(runT);
  craft.visible = true;
  debrisMesh.visible = false;
  $('speedBox').classList.remove('hot');
  $('hudNear').textContent = '0';
}

function start() {
  if (state === 'play') return;
  audio.init();
  audio.resume();
  reset();
  state = 'play';
  show(null);
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
}
function pause() {
  if (state !== 'play') return;
  state = 'pause';
  keys.clear(); touchSteer.clear(); touchBoost = false;
  audio.suspend();
  show('scrPause');
  $('btnResume').focus();
}
function resume() {
  if (state !== 'pause') return;
  state = 'play';
  audio.resume();
  show(null);
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
}
function restart() {
  state = 'over';
  start();
}

function crash() {
  state = 'dying';
  dyingT = 0;
  hitstop = 0.09;
  flashA = reduced ? 0.35 : 0.95;
  $('flash').style.background = '#fff6ea';
  camState.trauma = Math.min(1, camState.trauma + 1);
  camState.punch += 8;
  audio.crash();
  craft.visible = false;
  debrisMesh.visible = true;
  debris.forEach((d) => {
    d.p.set(px + rand(-0.8, 0.8), rand(0.3, 1), playerZ + rand(-1.5, 1));
    d.v.set(rand(-14, 14), rand(4, 16), rand(-30, 25));
    d.r.set(rand(0, 6), rand(0, 6), rand(0, 6));
    d.w.set(rand(-14, 14), rand(-14, 14), rand(-14, 14));
    d.s.set(rand(0.15, 0.7), rand(0.08, 0.3), rand(0.2, 1));
  });
  for (let i = 0; i < 40; i++) emitSpark(px + rand(-1, 1), rand(0.3, 1.2), playerZ + rand(-2, 1), rnd() < 0.5 ? -1 : 1);
  const b = best();
  const isNew = dist > b.dist;
  if (isNew) saveBest({ dist, kmh: Math.max(topKmh, b.kmh) });
  else if (topKmh > b.kmh) saveBest({ dist: b.dist, kmh: topKmh });
  $('oDist').textContent = `${fmt(dist)} m`;
  $('oTop').textContent = `${fmt(topKmh)} km/h`;
  $('oNear').textContent = `${nearCount}회`;
  $('oBest').textContent = `${fmt(Math.max(dist, b.dist))} m`;
  $('oNew').hidden = !isNew;
}

function popText(txt) {
  const p = $('pop');
  p.textContent = txt;
  p.classList.remove('on');
  void p.offsetWidth;
  p.classList.add('on');
}
function tierPop(v, name) {
  const t = $('tier');
  $('tierNum').textContent = `${fmt(v)} km/h`;
  $('tierName').textContent = name;
  t.classList.remove('on');
  void t.offsetWidth;
  t.classList.add('on');
  audio.tier();
}

function nearMiss(r) {
  nearCount++;
  streak = streakT > 0 ? streak + 1 : 1;
  streakT = 3;
  const g = Math.max(0, r.minGap);
  gauge = Math.min(1, gauge + 0.12 + 0.12 * (1 - g / GRAZE) + 0.02 * Math.min(streak, 5));
  slowT = 0.15;
  flashA = Math.max(flashA, reduced ? 0.08 : 0.22);
  $('flash').style.background = '#e9f7ff';
  camState.trauma = Math.min(1, camState.trauma + 0.28);
  camState.punch += 4;
  audio.whoosh(1 + (1 - g / GRAZE) * 0.5);
  popText(streak > 1 ? `스침 ${g.toFixed(2)} m  ×${streak}` : `스침 ${g.toFixed(2)} m`);
  $('hudNear').textContent = String(nearCount);
  for (let i = 0; i < 14; i++) emitSpark(px + r.side * PW, rand(0.3, 0.8), playerZ + rand(-1.5, 1), r.side);
}

function onBoostStart(fromPad) {
  camState.punch += fromPad ? 5 : 7;
  camState.trauma = Math.min(1, camState.trauma + 0.35);
  flashA = Math.max(flashA, reduced ? 0.12 : 0.45);
  $('flash').style.background = '#f4fbff';
  fireShock(false);
  audio.boost();
}

/* ---------- update ---------- */

function steerInput() {
  let s = 0;
  if (keys.has('KeyA') || keys.has('ArrowLeft')) s -= 1;
  if (keys.has('KeyD') || keys.has('ArrowRight')) s += 1;
  for (const v of touchSteer.values()) s += v;
  return clamp(s, -1, 1);
}

function autopilot() {
  let target = null, best = 1e9;
  for (const r of rows) {
    if (r.z - r.d / 2 > playerZ + ZB || r.z < -380) continue;
    const dz = -r.z;
    if (dz < best) {
      best = dz;
      let g0 = r.gaps[0];
      for (const g of r.gaps) if (Math.abs(g - px) < Math.abs(g0 - px)) g0 = g;
      target = r.open ? (r.gaps[0] + r.gaps[1]) / 2 : g0;
    }
  }
  if (qs.has('crash') && runT > parseFloat(qs.get('crash'))) target = px < 0 ? -12 : 12;
  if (target === null) return 0;
  return clamp((target - px) * 0.45, -1, 1);
}

function moveWorld(dz, dt) {
  for (const r of rocks) {
    r.z += dz;
    if (r.z - r.d / 2 > NEAR) placeRock(r);
  }
  for (const g of ROCK_GROUPS) g.frontier += dz;
  postPhase = (postPhase + dz) % POST_SP;
  archPhase = (archPhase + dz) % ARCH_SP;
  sandTex.offset.y = (sandTex.offset.y + dz / 60) % 1;
  trackTex.offset.y = (trackTex.offset.y + dz / TRACK_TILE) % 1;
  for (const l of lines) {
    l.z += dz * 1.08 + dt * 30;
    if (l.z > 14) seedLine(l, true);
  }
  for (const s of sparks) {
    if (s.life <= 0) continue;
    s.life -= dt;
    s.x += s.vx * dt; s.y = Math.max(0.05, s.y + s.vy * dt); s.z += s.vz * dt + dz * 0.5;
    s.vy -= 26 * dt;
  }
}

function updatePlay(dt) {
  runT += dt;
  const base = baseKmh(runT);
  let steer = steerInput();
  let want = boostHeld || keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('KeyW') || keys.has('ArrowUp') || touchBoost;
  if (AUTO) { steer = autopilot(); want = want || (qs.has('boost') && gauge > 0.25) || boosting; }
  const was = boosting;
  boosting = want && gauge > (boosting ? 0 : 0.08);
  if (boosting && !was) onBoostStart(false);
  if (boosting) gauge = Math.max(0, gauge - dt * 0.32);
  boostAmt = damp(boostAmt, boosting ? 1 : 0, boosting ? 5 : 2.2, dt);
  kmh = base + boostAmt * BOOST_KMH;
  topKmh = Math.max(topKmh, kmh);
  const ms = kmh / 3.6;
  const dz = ms * dt;
  dist += dz;

  const maxLat = latSpeed(kmh);
  vx = damp(vx, steer * maxLat, 9, dt);
  px += vx * dt;
  if (px > LIMIT) { px = LIMIT; vx = Math.min(vx, 0); }
  if (px < -LIMIT) { px = -LIMIT; vx = Math.max(vx, 0); }
  playerZ = damp(playerZ, -boostAmt * 0.9, 4, dt);

  for (const r of rows) r.z += dz;
  cursorZ += dz;
  moveWorld(dz, dt);
  spawnRows();

  const pf = playerZ + ZF, pb = playerZ + ZB;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const zPrev = r.z - dz;
    if (r.z + r.d / 2 > pf && zPrev - r.d / 2 < pb) {
      for (let j = 0; j < r.n; j++) {
        const it = r.items[j];
        if (!it.solid) continue;
        const gap = Math.abs(px - it.x) - (it.w / 2 + PW);
        if (gap < 0) { crash(); return; }
        if (gap < r.minGap) { r.minGap = gap; r.side = it.x > px ? 1 : -1; }
        if (gap < GRAZE && rnd() < 0.7) emitSpark(px + (it.x > px ? PW : -PW), rand(0.3, 0.8), playerZ + rand(-1.5, 1), it.x > px ? 1 : -1);
      }
    }
    if (r.pad && !r.padHit && r.z + 4.5 > pf && zPrev - 4.5 < pb && Math.abs(px - r.padX) < 1.4 + PW * 0.5) {
      r.padHit = true;
      gauge = Math.min(1, gauge + 0.3);
      audio.pad();
      onBoostStart(true);
      popText('부스트 충전');
    }
    if (!r.judged && r.z - r.d / 2 > pb) {
      r.judged = true;
      if (r.minGap < GRAZE) nearMiss(r);
    }
    if (r.z - r.d / 2 > NEAR) { rowPool.push(r); rows.splice(i, 1); }
  }

  if (streakT > 0) streakT -= dt;
  while (tierIdx < TIERS.length && kmh >= TIERS[tierIdx][0]) {
    const [v, name] = TIERS[tierIdx++];
    tierPop(v, name);
    if (v >= 1225) { fireShock(true); flashA = Math.max(flashA, reduced ? 0.15 : 0.6); audio.boom(); camState.trauma = Math.min(1, camState.trauma + 0.5); }
  }
}

function updateDying(dt, dtR) {
  dyingT += dtR;
  kmh = damp(kmh, 0, 2.2, dt);
  const dz = (kmh / 3.6) * dt;
  for (const r of rows) r.z += dz;
  moveWorld(dz, dt);
  boostAmt = damp(boostAmt, 0, 4, dt);
  for (let i = 0; i < DEBRIS; i++) {
    const d = debris[i];
    d.v.y -= 30 * dt;
    d.p.addScaledVector(d.v, dt);
    d.p.z += dz * 0.3;
    if (d.p.y < d.s.y / 2) { d.p.y = d.s.y / 2; d.v.y *= -0.35; d.v.x *= 0.7; d.v.z *= 0.7; d.w.multiplyScalar(0.7); }
    d.r.x += d.w.x * dt; d.r.y += d.w.y * dt; d.r.z += d.w.z * dt;
    dummy.position.copy(d.p);
    dummy.rotation.copy(d.r);
    dummy.scale.copy(d.s);
    dummy.updateMatrix();
    debrisMesh.setMatrixAt(i, dummy.matrix);
  }
  debrisMesh.instanceMatrix.needsUpdate = true;
  if (dyingT > 1.05 && state === 'dying') {
    state = 'over';
    show('scrOver');
    $('btnRetry').focus();
  }
}

/* ---------- draw instanced ---------- */

function drawWorld() {
  rocks.forEach((r, i) => {
    put(rockMesh, i * 2, r.x, 0, r.z, r.w, r.h, r.d);
    put(rockMesh, i * 2 + 1, r.x + r.tx, r.h, r.z, r.tw, r.th, r.d * 0.7);
  });
  finish(rockMesh, rocks.length * 2);

  let s = 0, l = 0;
  for (let i = 0; i < POST_N; i++) {
    const z = NEAR - i * POST_SP + postPhase;
    for (const sx of [-1, 1]) {
      put(structMesh, s++, sx * 11.9, 0, z, 0.22, 2.7, 0.22);
      put(lampMesh, l++, sx * 11.75, 2.75, z, 0.55, 0.14, 0.3);
    }
  }
  for (let i = 0; i < ARCH_N; i++) {
    const z = NEAR - 30 - i * ARCH_SP + archPhase;
    put(structMesh, s++, -12.9, 0, z, 1.2, 10.5, 1.4);
    put(structMesh, s++, 12.9, 0, z, 1.2, 10.5, 1.4);
    put(structMesh, s++, 0, 9.6, z, 27, 1.2, 1.4);
    put(lampMesh, l++, 0, 9.55, z + 0.75, 24, 0.16, 0.12);
  }
  finish(structMesh, s);
  finish(lampMesh, l);

  let o = 0, c = 0, sm = 0, p = 0;
  for (const r of rows) {
    if (r.z < FAR - 40) continue;
    for (let j = 0; j < r.n && o < OBS_MAX; j++) {
      const it = r.items[j];
      put(obsMesh, o, it.x, it.y0, r.z, it.w, it.h, r.d);
      tint(obsMesh, o++, it.kind === 1 ? PILLAR_C : it.kind === 2 ? BEAM_C : WALL_C);
      if (it.kind === 2) {
        put(capMesh, c++, it.x, it.y0 - 0.02, r.z, it.w + 0.05, 0.3, r.d + 0.05);
      } else {
        put(capMesh, c++, it.x, it.y0 + it.h - 0.32, r.z, it.w + 0.06, 0.34, r.d + 0.06);
        if (it.kind === 0) put(capMesh, c++, it.x, 0.5, r.z, it.w + 0.06, 0.24, r.d + 0.06);
        else put(seamMesh, sm++, it.x, 0.55, r.z + r.d / 2 + 0.02, it.w * 0.7, 0.07, 0.04);
      }
    }
    if (r.pad) {
      for (let k = 0; k < 4; k++) put(padMesh, p++, r.padX, 0.03, r.z - 3.3 + k * 2.2, 2.8, 0.05, 1.3);
    }
  }
  finish(obsMesh, o);
  finish(capMesh, c);
  finish(seamMesh, sm);
  finish(padMesh, p);
}

function drawFxMeshes(dtR, ms) {
  const k = clamp((kmh - 250) / 900, 0, 1.3);
  const len = 0.4 + ms * 0.05 * (1 + boostAmt * 0.7);
  lines.forEach((ln, i) => put(lineMesh, i, ln.x, ln.y, ln.z, ln.t, ln.t, len));
  finish(lineMesh, LINES);
  lineMat.opacity = clamp(k * 0.3 + boostAmt * 0.2, 0, 0.5) * (reduced ? 0.45 : 1);

  let n = 0;
  for (const sp of sparks) {
    if (sp.life <= 0) continue;
    put(sparkMesh, n++, sp.x, sp.y, sp.z, 0.05, 0.05, 0.25 + sp.life * 3);
  }
  finish(sparkMesh, n);

  for (const m of shocks) {
    if (!m.visible) continue;
    m.userData.t += dtR / 0.4;
    const t = m.userData.t;
    if (t >= 1) { m.visible = false; continue; }
    const e = 1 - (1 - t) * (1 - t) * (1 - t);
    const sc = (1.2 + e * 4.5) * m.userData.big;
    m.scale.set(sc, sc * 0.7, 0.6 + e * 2);
    m.position.set(px, 0.6, playerZ + 1.2 + e * 1.5);
    m.material.uniforms.uA.value = (1 - t) * (1 - t) * 0.55;
  }
}

/* ---------- camera ---------- */

function pnoise(t, s) {
  return Math.sin(t * 1.0 + s * 1.7) * 0.5 + Math.sin(t * 2.31 + s * 3.1) * 0.3 + Math.sin(t * 4.67 + s * 5.3) * 0.2;
}

function updateCamera(dtR) {
  const k = clamp((kmh - 300) / 1000, 0, 1.25);
  const rm = reduced ? 0.15 : 1;
  camState.punch *= Math.exp(-dtR / 0.25);
  const kf = Math.min(k, 1);
  // 세로 화면이면 시야를 넓히고 뒤로 뺀다
  const portrait = clamp((1.2 - camera.aspect) / 0.75, 0, 1);
  const fovT = (reduced ? 65 + 18 * kf : 65 + 28 * kf) + 12 * boostAmt + camState.punch * rm + 22 * portrait;
  camState.fov = damp(camState.fov, Math.min(fovT, 110 + 14 * portrait), 5, dtR);
  camera.fov = camState.fov;
  camera.updateProjectionMatrix();

  camState.x = damp(camState.x, px * 0.78, 4.5, dtR);
  camState.back = damp(camState.back, 6.0 + 0.5 * k + 0.6 * boostAmt + 3.2 * portrait, 3, dtR);
  const up = 2.6 + 0.15 * k - 0.75 * boostAmt + 0.9 * portrait;

  camState.t += dtR;
  camState.trauma = Math.max(0, camState.trauma - 1.3 * dtR);
  const tr = camState.trauma * camState.trauma;
  const st = camState.t * 34;
  const amp = (state === 'play' || state === 'dying' ? 0.008 + 0.05 * k * k + 0.035 * boostAmt : 0.004) + tr * 0.6;
  const sx = pnoise(st, 1) * amp * rm, sy = pnoise(st * 1.13, 2) * amp * rm;
  camera.position.set(camState.x + sx, up + sy, camState.back);
  camera.lookAt(camState.x * 0.85 + px * 0.15, 1.1 - 0.15 * boostAmt, -40);
  camera.rotateZ(-vx * 0.006 + pnoise(st * 0.8, 3) * tr * 0.08 * rm);
  sky.position.copy(camera.position);
}

/* ---------- loop ---------- */

const hudKmh = $('hudKmh'), hudDist = $('hudDist'), kmhBox = $('kmhBox'), gaugeFill = $('gaugeFill'), gaugeTxt = $('gaugeTxt'), flashEl = $('flash'), speedBox = $('speedBox'), gaugeEl = $('gauge'), hud = $('hud');
let last = performance.now();
let slowFrames = 0, quality = lowEnd ? 1 : 2, perfT = 0, perfN = 0;

function frame(now) {
  requestAnimationFrame(frame);
  const dtR = clamp((now - last) / 1000, 0, 1 / 20);
  last = now;
  if (paused4shot) { composer.render(); return; }

  if (hitstop > 0) hitstop -= dtR;
  let ts = 1;
  if (slowT > 0) { slowT -= dtR; ts = lerp(1, 0.35, clamp(slowT / 0.15, 0, 1)); }
  if (hitstop > 0) ts = 0;
  const dt = dtR * ts;

  if (state === 'play') {
    // 프레임이 튀어도 충돌을 건너뛰지 않게 쪼개서 진행
    const n = Math.max(1, Math.ceil(dt * 60 - 0.01));
    for (let i = 0; i < n && state === 'play'; i++) updatePlay(dt / n);
  }
  else if (state === 'dying' || state === 'over') updateDying(dt, dtR);
  else if (state === 'title') {
    kmh = 260; boostAmt = 0;
    const dz = (kmh / 3.6) * dt;
    moveWorld(dz, dt);
    px = Math.sin(now / 2400) * 3; vx = Math.cos(now / 2400) * 3 * 1.4;
  }

  const ms = kmh / 3.6;
  const k = clamp((kmh - 300) / 1000, 0, 1.25);

  // 기체 자세
  if (craft.visible) {
    craft.position.set(px, 0.16 + Math.sin(now / 160) * 0.03 + (state === 'play' ? Math.sin(now / 9) * 0.012 * k : 0), playerZ);
    craft.rotation.z = damp(craft.rotation.z, clamp(-vx * 0.03, -0.6, 0.6), 10, dtR);
    craft.rotation.y = damp(craft.rotation.y, clamp(-vx * 0.006, -0.15, 0.15), 10, dtR);
    craft.rotation.x = damp(craft.rotation.x, boostAmt * 0.04, 6, dtR);
    const flick = 0.85 + Math.random() * 0.3;
    flames.forEach((f) => {
      const r = f.userData.r * (1 + boostAmt * 0.5);
      f.scale.set(r, r, (0.7 + ms * 0.005 + boostAmt * 1.8) * flick);
    });
    flameMat.uniforms.uAlpha.value = 0.7 + boostAmt * 0.2;
    const tl = 1 + ms * 0.06;
    trails.forEach((t) => t.scale.set(0.035, 0.035, tl));
    trailMat.opacity = clamp((kmh - 500) / 700, 0, 0.45) + boostAmt * 0.2;
    glowCard.visible = true;
    glowCard.position.set(px, 0.03, playerZ + 0.8);
    glowCard.material.opacity = 0.22 + boostAmt * 0.35;
  } else glowCard.visible = false;

  if (state !== 'pause') {
    drawWorld();
    drawFxMeshes(dtR, ms);
  }
  updateCamera(dtR);

  // 화면 효과 세기
  const rm = reduced ? 0.35 : 1;
  const inten = (clamp((kmh - 450) / 750, 0, 1) * 0.65 + boostAmt * 0.5) * rm;
  const allowBlur = quality >= 2 && !reduced;
  SU.uBlur.value = allowBlur ? clamp(k * 0.05 + boostAmt * 0.06, 0, 0.12) : 0;
  SU.uCA.value = allowBlur ? boostAmt * 0.006 + (slowT > 0 ? 0.008 : 0) : 0;
  SU.uVig.value = 0.25 + 0.25 * k + 0.15 * boostAmt;
  SU.uVigR.value = 0.6 - 0.25 * k - 0.1 * boostAmt;
  vp.set(camState.x, 1.2, -400).project(camera);
  SU.uCenter.value.set(vp.x * 0.5 + 0.5, vp.y * 0.5 + 0.5);
  if (screenShock < 1) {
    screenShock += dtR / 0.55;
    vp.set(px, 0.6, playerZ).project(camera);
    SU.uShockC.value.set(vp.x * 0.5 + 0.5, vp.y * 0.5 + 0.5);
    SU.uShock.value = screenShock * 1.1;
    SU.uShockAmt.value = screenShockAmt * (1 - screenShock);
  } else SU.uShockAmt.value = 0;
  bloom.enabled = quality >= 1;

  drawFx(dtR, state === 'pause' ? 0 : inten, allowBlur ? boostAmt : 0);
  flashA = damp(flashA, 0, 9, dtR);
  flashEl.style.opacity = flashA.toFixed(3);

  if (!hud.hidden) {
    const shown = Math.round(kmh);
    if (shown !== prevKmhShown) { hudKmh.textContent = fmt(shown); prevKmhShown = shown; }
    hudDist.textContent = `${dist.toLocaleString('ko-KR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} m`;
    const j = reduced ? 0 : (k * k * 2.2 + boostAmt * 1.5);
    kmhBox.style.transform = j > 0.05 ? `translate(${((Math.random() - 0.5) * j).toFixed(2)}px, ${((Math.random() - 0.5) * j).toFixed(2)}px)` : '';
    speedBox.classList.toggle('hot', kmh >= 1000);
    hud.classList.toggle('split', boostAmt > 0.4 && !reduced);
    gaugeFill.style.transform = `scaleX(${gauge.toFixed(3)})`;
    gaugeEl.classList.toggle('full', gauge > 0.99);
    gaugeTxt.textContent = `${Math.round(gauge * 100)}%`;
  }

  audio.update(kmh, boostAmt, state === 'play' ? 1 : state === 'title' ? 0.35 : state === 'dying' ? 0.2 : 0, dtR);

  renderer.info.reset();
  composer.render(dtR);

  // 프레임이 계속 느리면 블러부터 끈다
  if (state === 'play') {
    perfT += dtR; perfN++;
    if (perfT > 2) {
      if (perfT / perfN > 1 / 45) slowFrames++;
      else slowFrames = 0;
      if (slowFrames >= 2 && quality > 0) { quality--; slowFrames = 0; }
      perfT = 0; perfN = 0;
    }
  }
}

/* ---------- input ---------- */

function setMute(m) {
  audio.setMuted(m);
  const b = $('btnMute');
  b.setAttribute('aria-pressed', String(m));
  b.textContent = m ? '소리 켜기' : '소리 끄기';
  try { localStorage.setItem('graze.mute', m ? '1' : '0'); } catch { /* 무시 */ }
}

const GAME_KEYS = new Set(['KeyA', 'KeyD', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight', 'KeyW', 'ArrowUp', 'ArrowDown', 'Space']);
addEventListener('keydown', (e) => {
  const tag = e.target && e.target.tagName;
  const onControl = tag === 'BUTTON' || tag === 'A';
  if (GAME_KEYS.has(e.code) && !onControl) e.preventDefault();
  keys.add(e.code);
  if (e.repeat) return;
  switch (e.code) {
    case 'KeyM': setMute(!audio.muted); break;
    case 'Escape': case 'KeyP':
      if (state === 'play') pause(); else if (state === 'pause') resume();
      break;
    case 'KeyR':
      if (state === 'play' || state === 'pause' || state === 'over') restart();
      break;
    case 'Enter': case 'Space':
      if (onControl) break;
      if (state === 'title' || state === 'over') start();
      else if (state === 'pause') resume();
      break;
  }
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => { keys.clear(); touchSteer.clear(); touchBoost = false; if (state === 'play') pause(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });

function markTouch() { document.documentElement.classList.add('touch'); }
if (coarse) markTouch();
addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse') return;
  markTouch();
  if (state !== 'play' || e.target.closest('button, a')) return;
  touchSteer.set(e.pointerId, e.clientX < innerWidth / 2 ? -1 : 1);
});
addEventListener('pointermove', (e) => {
  if (touchSteer.has(e.pointerId)) touchSteer.set(e.pointerId, e.clientX < innerWidth / 2 ? -1 : 1);
});
for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, (e) => touchSteer.delete(e.pointerId));

const boostBtn = $('btnBoost');
const boostOff = () => { touchBoost = false; boostBtn.classList.remove('held'); };
boostBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  touchBoost = true;
  boostBtn.classList.add('held');
  try { boostBtn.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) boostBtn.addEventListener(ev, boostOff);
boostBtn.addEventListener('contextmenu', (e) => e.preventDefault());

$('btnStart').addEventListener('click', start);
$('btnRetry').addEventListener('click', restart);
$('btnResume').addEventListener('click', resume);
$('btnRestartP').addEventListener('click', restart);
$('btnPause').addEventListener('click', pause);
$('btnMute').addEventListener('click', () => { audio.init(); setMute(!audio.muted); });

matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', (e) => { reduced = e.matches; });

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
  SU.uAspect.value = innerWidth / innerHeight;
  sizeFx();
});

// 확인용 훅 (?test=1 일 때만)
if (qs.get('test') === '1') {
  window.__THREE_GAME_TEST_HOOKS__ = {
    seed(n) { seedState = n >>> 0; },
    setPausedForScreenshot(v) { paused4shot = !!v; },
    setReducedMotion(v) { reduced = !!v; },
    setState(name) {
      if (name === 'title') { state = 'over'; show(null); state = 'title'; show('scrTitle'); }
      else if (name === 'play' || name === 'boost') {
        state = 'over'; start(); runT = 100; kmh = baseKmh(runT);
        for (let i = 0; i < 90; i++) updatePlay(1 / 60);
        if (name === 'boost') { gauge = 1; boostHeld = true; for (let i = 0; i < 40; i++) updatePlay(1 / 60); }
        if (state !== 'play') throw new Error('crashed while preparing');
      } else if (name === 'over') {
        state = 'over'; start(); runT = 60; for (let i = 0; i < 30; i++) updatePlay(1 / 60);
        crash(); for (let i = 0; i < 80; i++) updateDying(1 / 60, 1 / 60);
      } else throw new Error(`unknown state ${name}`);
      return { state: name };
    },
  };
  Object.defineProperty(window, '__THREE_GAME_DIAGNOSTICS__', {
    get: () => ({ state, kmh: Math.round(kmh), dist: Math.round(dist), rows: rows.length, quality, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles }),
  });
}

if (AUTO) start();
requestAnimationFrame(frame);
