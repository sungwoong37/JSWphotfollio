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
const GRAZE = 1.9;
// 충돌 판정은 눈에 보이는 크기보다 작게 잡는다
const HIT_SLACK = 0.55, CAR_HIT_L = 3.2;
// 스침 등급: 차와의 최소 간격(m) 기준. 겹쳤는데 판정상 무사하면 INSANE
// 레이싱 게임의 NEAR MISS, 트래픽 레이서의 CLOSE CALL, 리듬 게임의 PERFECT·GOOD 단계를 섞었다
const GRADES = [
  { max: 0, name: 'INSANE', gauge: 0.35, kmh: 44, cls: 'gx' },
  { max: 0.25, name: 'PERFECT', gauge: 0.3, kmh: 34, cls: 'g0' },
  { max: 0.7, name: 'CLOSE CALL', gauge: 0.22, kmh: 24, cls: 'g1' },
  { max: 1.2, name: 'NEAR MISS', gauge: 0.15, kmh: 16, cls: 'g2' },
  { max: 99, name: 'GOOD', gauge: 0.1, kmh: 10, cls: 'g3' },
];
// 콤보 단계 이름
const COMBO_TIERS = [[20, 'UNSTOPPABLE'], [10, 'ON FIRE'], [5, 'HEATING UP'], [0, 'COMBO']];
const COMBO_WINDOW = 3.5, COMBO_MAX_KMH = 900;
// 콤보 부스트: 스칠 때마다 쌓이고, 다 차면 잠깐 엄청난 속도로 앞차를 날리며 달린다
const OD_TIME = 4, OD_KMH = 1500;
// 다른 차
const LANES = [-6.6, -2.2, 2.2, 6.6];
const TRAFFIC_KMH = 190, TRAFFIC_MS = TRAFFIC_KMH / 3.6;
const CAR_HW = 0.95, CAR_L = 4.4;
const LIVES = 3;
// 코너
const BANK = 40;
const DRIFT = 13;
const RAIL_X = 11.3;

const baseKmh = (t) => 300 + 820 * (1 - Math.exp(-t / 55)) + 2.2 * t;
const latSpeed = (kmh) => 20 + (kmh / 3.6) * 0.035;
const waveInterval = (d) => lerp(1.7, 0.8, d);

/* ---------- 코너: 직선 트랙 좌표를 곡선 트랙으로 ---------- */
// 물체는 모두 곧은 트랙 위에 두고 정점 셰이더에서 굽힌다.
// 표 한 칸 = 플레이어 기준 거리 d 에서 (중심선 x, 직선 대비 z 차이, 진행 방향, 곡률)
const TR_N = 80, TR_D0 = -60, TR_STEP = 15;
const BU = { uTr: { value: new Float32Array(TR_N * 4) }, uBank: { value: BANK } };
const BEND_GLSL = /* glsl */ `
uniform vec4 uTr[${TR_N}];
uniform float uBank;
vec4 bendW(vec4 wp) {
  float f = (-wp.z - (${TR_D0.toFixed(1)})) / ${TR_STEP.toFixed(1)};
  float fc = clamp(f, 0.0, ${(TR_N - 1.001).toFixed(3)});
  int i = int(fc);
  vec4 a = mix(uTr[i], uTr[i + 1], fc - float(i));
  float ex = (f - fc) * ${TR_STEP.toFixed(1)};
  float dc = ${TR_D0.toFixed(1)} + fc * ${TR_STEP.toFixed(1)};
  float c = cos(a.z), s = sin(a.z);
  float xl = wp.x;
  wp.x = a.x + ex * s + xl * c;
  wp.z = -dc + a.y - ex * c + xl * s;
  wp.y -= uBank * a.w * clamp(xl, -14.0, 14.0);
  return wp;
}
`;
{
  const C = THREE.ShaderChunk;
  const pv = C.project_vertex.replace('mvPosition = modelViewMatrix * mvPosition;', 'mvPosition = viewMatrix * bendW( modelMatrix * mvPosition );');
  const wv = C.worldpos_vertex.replace('worldPosition = modelMatrix * worldPosition;', 'worldPosition = bendW( modelMatrix * worldPosition );');
  if (pv === C.project_vertex || wv === C.worldpos_vertex) throw new Error('three 셰이더 조각이 바뀌었다');
  C.project_vertex = pv;
  C.worldpos_vertex = wv;
  C.batching_pars_vertex += BEND_GLSL;
}
function bindBend(sh) { sh.uniforms.uTr = BU.uTr; sh.uniforms.uBank = BU.uBank; }
const bendDepth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
bendDepth.onBeforeCompile = bindBend;

// 코스: 직선과 코너 구간을 앞으로 계속 이어 붙인다
const course = [];
let courseEnd = 0, turnSign = 1, trackS = 0, heading = 0;
const sstep = (t) => t * t * (3 - 2 * t);
function courseReset(s) {
  course.length = 0;
  course.push({ s0: s - 600, s1: s + 260, K: 0 });
  courseEnd = s + 260;
  turnSign = rnd() < 0.5 ? -1 : 1;
  extendCourse(s);
}
function extendCourse(s) {
  const ms = Math.max(kmh, 260) / 3.6;
  const d = clamp((kmh - 300) / 900, 0, 1);
  while (courseEnd < s + 1300) {
    const prev = course[course.length - 1];
    let len, K = 0;
    if (prev.K !== 0) len = clamp(ms * rand(1.4, 2.8), 140, 800);
    else {
      len = clamp(ms * rand(3.2, 5.5), 380, 2200);
      if (rnd() < 0.75) turnSign = -turnSign;
      K = turnSign / rand(lerp(340, 235, d), lerp(500, 340, d));
    }
    course.push({ s0: courseEnd, s1: courseEnd + len, K });
    courseEnd += len;
  }
  while (course.length > 3 && course[1].s1 < s - 400) course.shift();
}
function curvAt(s) {
  for (const c of course) {
    if (s >= c.s1) continue;
    if (s < c.s0 || c.K === 0) return 0;
    const u = (s - c.s0) / (c.s1 - c.s0);
    return c.K * sstep(Math.min(u / 0.3, 1)) * sstep(Math.min((1 - u) / 0.3, 1));
  }
  return 0;
}
const TR = BU.uTr.value;
function buildTrack() {
  const i0 = -TR_D0 / TR_STEP;
  let th = 0, x = 0, z = 0;
  TR.fill(0, i0 * 4, i0 * 4 + 3);
  TR[i0 * 4 + 3] = curvAt(trackS);
  for (let i = i0; i < TR_N - 1; i++) {
    const d = TR_D0 + i * TR_STEP, k = curvAt(trackS + d + TR_STEP / 2);
    const tm = th + k * TR_STEP / 2;
    th += k * TR_STEP;
    x += TR_STEP * Math.sin(tm); z -= TR_STEP * Math.cos(tm);
    const o = (i + 1) * 4, dn = d + TR_STEP;
    TR[o] = x; TR[o + 1] = z + dn; TR[o + 2] = th; TR[o + 3] = curvAt(trackS + dn);
  }
  th = 0; x = 0; z = 0;
  for (let i = i0; i > 0; i--) {
    const d = TR_D0 + i * TR_STEP, k = curvAt(trackS + d - TR_STEP / 2);
    const tm = th - k * TR_STEP / 2;
    th -= k * TR_STEP;
    x -= TR_STEP * Math.sin(tm); z += TR_STEP * Math.cos(tm);
    const o = (i - 1) * 4, dn = d - TR_STEP;
    TR[o] = x; TR[o + 1] = z + dn; TR[o + 2] = th; TR[o + 3] = curvAt(trackS + dn);
  }
}
// 셰이더와 같은 변환 (카메라 조준용)
const tp = { x: 0, y: 0, z: 0 };
function toWorld(xl, y, d) {
  const f = (d - TR_D0) / TR_STEP;
  const fc = clamp(f, 0, TR_N - 1.001);
  const i = fc | 0, t = fc - i, o = i * 4;
  const ax = lerp(TR[o], TR[o + 4], t), az = lerp(TR[o + 1], TR[o + 5], t);
  const th = lerp(TR[o + 2], TR[o + 6], t), k = lerp(TR[o + 3], TR[o + 7], t);
  const ex = (f - fc) * TR_STEP, dc = TR_D0 + fc * TR_STEP, c = Math.cos(th), sn = Math.sin(th);
  tp.x = ax + ex * sn + xl * c;
  tp.z = -dc + az - ex * c + xl * sn;
  tp.y = y - BANK * k * clamp(xl, -14, 14);
  return tp;
}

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
    uDark: { value: 0 },
    uDarkC: { value: new THREE.Vector2(0.5, 0.3) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uCenter, uShockC;
    uniform float uAspect, uBlur, uCA, uVig, uVigR, uShock, uShockAmt, uDark;
    uniform vec2 uDarkC;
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
      if (uDark > 0.001) {
        float dd = length((vUv - uDarkC) * vec2(uAspect, 1.0));
        col *= 1.0 - uDark * smoothstep(0.04, 0.22, dd);
      }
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
const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, GROUND_LEN, 34, 260), new THREE.MeshLambertMaterial({ map: sandTex }));
ground.rotation.x = -Math.PI / 2;
ground.position.set(0, -0.02, NEAR - GROUND_LEN / 2);
ground.receiveShadow = true;
ground.frustumCulled = false;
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
const track = new THREE.Mesh(new THREE.PlaneGeometry(TRACK * 2 + 2.6, GROUND_LEN, 2, 260), new THREE.MeshLambertMaterial({ map: trackTex }));
track.rotation.x = -Math.PI / 2;
track.position.set(0, 0, NEAR - GROUND_LEN / 2);
track.receiveShadow = true;
track.frustumCulled = false;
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
let postPhase = 0, postTotal = 0, archPhase = 0;

// 가드레일 (빨강·흰색 번갈아)
const railMesh = instanced(unitBox, new THREE.MeshLambertMaterial({ color: 0xffffff }), POST_N * 2, { shadow: true, color: true });
const RAIL_C = [new THREE.Color('#b8301c'), new THREE.Color('#e6dccb')];

// 코너 바깥쪽 화살표 표지
const chevTex = canvasTex(128, 64, (g, w, h) => {
  g.fillStyle = '#c8321e'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#f6efe2';
  for (const x0 of [14, 54, 94]) {
    g.beginPath();
    g.moveTo(x0, 8); g.lineTo(x0 + 14, 8); g.lineTo(x0 + 30, 32); g.lineTo(x0 + 14, 56); g.lineTo(x0, 56); g.lineTo(x0 + 16, 32);
    g.closePath(); g.fill();
  }
}, 1, 1);
chevTex.wrapS = chevTex.wrapT = THREE.ClampToEdgeWrapping;
const chevMesh = instanced(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: chevTex, side: THREE.DoubleSide, color: new THREE.Color(1.25, 1.25, 1.25) }), 64);
const SIGN_SP = 22;

/* ---------- traffic ---------- */

const CARS_MAX = 72;
const carBodyMesh = instanced(unitBox, new THREE.MeshLambertMaterial({ color: 0xffffff }), CARS_MAX * 2, { shadow: true, color: true });
const carDarkMesh = instanced(unitBox, new THREE.MeshLambertMaterial({ color: 0xffffff }), CARS_MAX * 7, { shadow: true, color: true });
const carLightMesh = instanced(unitBoxC, new THREE.MeshBasicMaterial({ color: 0xffffff }), CARS_MAX * 3, { color: true });
const CAR_COLORS = ['#e8e1d3', '#1f2126', '#2c5d8a', '#d0a63a', '#56653f', '#8f2a20', '#7c7f86', '#e06a2c'].map((c) => new THREE.Color(c));
const GLASS_C = new THREE.Color('#1c2630'), TIRE_C = new THREE.Color('#121012');
const TAIL_C = new THREE.Color(5, 0.32, 0.18), TAIL_DIM = new THREE.Color(1.6, 0.1, 0.06), SIGNAL_C = new THREE.Color(5, 2.4, 0.3);
// [0 차체 / 1 어두운 부분, x, 바닥 y, z, 폭, 높이, 길이], 차 뒤쪽이 +z
const CAR_PARTS = [
  [0, 0, 0.2, 0, 1.9, 0.58, 4.4],
  [0, 0, 1.22, 0.35, 1.42, 0.07, 1.75],
  [1, 0, 0.76, 0.3, 1.56, 0.48, 2.15],
  [1, -0.84, 0, -1.4, 0.34, 0.64, 0.72],
  [1, 0.84, 0, -1.4, 0.34, 0.64, 0.72],
  [1, -0.84, 0, 1.4, 0.34, 0.64, 0.72],
  [1, 0.84, 0, 1.4, 0.34, 0.64, 0.72],
  [1, 0, 0.98, 2.0, 1.8, 0.06, 0.4],
  [1, 0, 0.08, 2.18, 1.75, 0.14, 0.08],
];
const SPOILER = 7;
// 미등 [x, y, z, 폭, 높이, 길이]
const CAR_LIGHTS = [[-0.6, 0.62, 2.21, 0.5, 0.13, 0.06], [0.6, 0.62, 2.21, 0.5, 0.13, 0.06], [0, 0.64, 2.215, 0.7, 0.04, 0.05]];

// 충돌 기회 회복 아이템 (초록 십자)
const itemMesh = instanced(unitBoxC, new THREE.MeshBasicMaterial({ color: new THREE.Color(1.6, 3.4, 2.0) }), 8);
const itemGlowMesh = instanced(unitBoxC, new THREE.MeshBasicMaterial({ color: new THREE.Color(0.35, 1.5, 0.7), transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false }), 8);
const items = [];
let itemTimer = 15;

const cars = [];
const carPool = [];
let waveZ = -90, prevFree = [0, 1, 2, 3];
function newCar() {
  const c = carPool.pop() || {};
  Object.assign(c, {
    x: 0, y: 0, z: 0, ms: TRAFFIC_MS, lane: 0, tx: 0, change: 0, changing: false, color: CAR_COLORS[0], spoiler: false,
    minGap: 99, side: 1, judged: false, hit: false, smashed: false, hitT: 0, vx: 0, vy: 0, yaw: 0, roll: 0, wy: 0, wr: 0,
  });
  return c;
}
function clearCars() {
  while (cars.length) carPool.push(cars.pop());
}
function spawnTraffic() {
  while (waveZ > FAR) {
    const d = clamp((kmh - 300) / 900, 0, 1);
    const interval = waveInterval(d);
    waveZ -= Math.max(kmh / 3.6 - TRAFFIC_MS, 15) * interval;
    makeWave(waveZ, d, latSpeed(kmh) * interval * 0.6);
  }
}
function makeWave(z, d, reach) {
  const title = state === 'title';
  const pool = title ? [0, 3] : [0, 1, 2, 3];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = (rnd() * (i + 1)) | 0;
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const r = rnd();
  const n = title ? 1 : r < lerp(0.55, 0.2, d) ? 1 : r < lerp(0.92, 0.62, d) ? 2 : 3;
  const occ = pool.slice(0, n);
  let free = [0, 1, 2, 3].filter((l) => !occ.includes(l));
  // 바로 앞 무리의 빈 차선에서 닿을 수 있는 빈 차선이 꼭 하나는 있게
  const reachable = () => free.some((f) => prevFree.some((p) => Math.abs(LANES[f] - LANES[p]) <= reach));
  if (!title && !reachable()) {
    let bi = 0, bd = 1e9;
    occ.forEach((l, i) => {
      const dd = Math.min(...prevFree.map((p) => Math.abs(LANES[l] - LANES[p])));
      if (dd < bd) { bd = dd; bi = i; }
    });
    occ.splice(bi, 1);
    free = [0, 1, 2, 3].filter((l) => !occ.includes(l));
  }
  for (const l of occ) {
    if (cars.length >= CARS_MAX) break;
    const c = newCar();
    c.lane = l;
    c.x = LANES[l] + rand(-0.3, 0.3);
    c.z = z + rand(-5, 5);
    c.color = CAR_COLORS[(rnd() * CAR_COLORS.length) | 0];
    c.spoiler = rnd() < 0.4;
    if (!title && occ.length === 1 && d > 0.05 && rnd() < 0.3) c.change = l === 0 ? 1 : l === 3 ? -1 : rnd() < 0.5 ? -1 : 1;
    cars.push(c);
  }
  if (!title && itemTimer <= 0 && items.length < 2 && free.length) {
    const l = free[(rnd() * free.length) | 0];
    items.push({ x: LANES[l], z: z + rand(-3, 3), t: rnd() * 6 });
    itemTimer = hits > 0 ? rand(10, 16) : rand(20, 30);
  }
  prevFree = free;
}

function moveCars(dz, dt) {
  waveZ += dz - TRAFFIC_MS * dt;
  for (let i = items.length - 1; i >= 0; i--) {
    items[i].z += dz;
    if (items[i].z > NEAR) items.splice(i, 1);
  }
  for (let i = cars.length - 1; i >= 0; i--) {
    const c = cars[i];
    c.z += dz - c.ms * dt;
    if (c.hit) {
      c.hitT += dt;
      c.ms = damp(c.ms, TRAFFIC_MS, 0.8, dt);
      c.x += c.vx * dt; c.vx *= Math.exp(-1.2 * dt);
      c.vy -= 24 * dt; c.y += c.vy * dt;
      if (c.y < 0) { c.y = 0; c.vy *= -0.3; c.vx *= 0.6; c.wy *= 0.6; c.wr *= 0.4; }
      c.yaw += c.wy * dt; c.roll += c.wr * dt;
      if (!c.smashed && Math.abs(c.x) > RAIL_X - 1.2) { c.x = Math.sign(c.x) * (RAIL_X - 1.2); c.vx *= -0.4; }
    } else if (c.change) {
      if (!c.changing && c.z > -240) { c.changing = true; c.tx = LANES[c.lane + c.change]; }
      if (c.changing) {
        const dx = c.tx - c.x, step = 4.2 * dt;
        c.x += clamp(dx, -step, step);
        c.yaw = -Math.sign(dx) * Math.min(Math.abs(dx), 1) * 0.06;
        if (Math.abs(dx) < 0.01) { c.lane += c.change; c.change = 0; c.changing = false; c.yaw = 0; }
      }
    }
    if (c.z - CAR_L > NEAR || c.z < FAR - 600 || c.hitT > 3.5) { carPool.push(c); cars.splice(i, 1); }
  }
  spawnTraffic();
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
  uniforms: { uCore: { value: new THREE.Color(3.2, 3.6, 4.0) }, uEdge: { value: new THREE.Color(0.2, 0.6, 2.2) }, uAlpha: { value: 1 }, uTr: BU.uTr, uBank: BU.uBank },
  vertexShader: BEND_GLSL + /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * viewMatrix * bendW(modelMatrix * vec4(position,1.0)); }`,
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

// 콤보 부스트 충전: 노즐로 빛이 모인다
const CHARGE_TIME = 0.9;
const NOZZLES = [[-0.98, 0.42, 1.31], [0.98, 0.42, 1.31], [0, 0.5, 1.58]];
const CHG_N = 72;
const chargeMesh = new THREE.InstancedMesh(unitBoxC, new THREE.MeshBasicMaterial({ color: new THREE.Color(3.4, 2.5, 1.1), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }), CHG_N);
chargeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
chargeMesh.frustumCulled = false;
chargeMesh.count = 0;
craft.add(chargeMesh);
const chg = Array.from({ length: CHG_N }, (_, i) => ({ n: i % 3, x: 0, y: 0, z: 0, s: 1 }));
function seedChg(p) {
  const [nx, ny, nz] = NOZZLES[p.n];
  const a = rand(0, Math.PI * 2), r = rand(1.4, 3.4);
  p.x = nx + Math.cos(a) * r;
  p.y = Math.max(0.1, ny + Math.sin(a) * r * 0.7);
  p.z = nz + rand(0.2, 2.2);
  p.s = rand(0.6, 1.2);
}
const chargeGlows = NOZZLES.map(([x, y, z]) => {
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10), new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 3, 1.5), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
  m.position.set(x, y, z + 0.05);
  m.visible = false;
  craft.add(m);
  return m;
});
const chargeRings = [0, 1].map(() => {
  const m = new THREE.Mesh(new THREE.RingGeometry(0.92, 1, 48), new THREE.MeshBasicMaterial({ color: new THREE.Color(2.6, 2.0, 1.0), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
  m.position.set(0, 0.45, 1.7);
  m.visible = false;
  craft.add(m);
  return m;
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
  uniforms: { uA: { value: 0 }, uCol: { value: new THREE.Color(1.1, 1.35, 1.7) }, uTr: BU.uTr, uBank: BU.uBank },
  vertexShader: BEND_GLSL + /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * viewMatrix * bendW(modelMatrix * vec4(position,1.0)); }`,
  fragmentShader: /* glsl */ `
    uniform float uA; uniform vec3 uCol; varying vec2 vUv;
    void main(){ float e = 1.0 - abs(vUv.y * 2.0 - 1.0); e = e * e * e; gl_FragColor = vec4(uCol, e * uA); }`,
});
const shocks = [0, 1].map(() => {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(1, 0.55, 1.1, 48, 1, true).rotateX(Math.PI / 2), shockMat.clone());
  m.material.uniforms.uTr = BU.uTr;
  m.material.uniforms.uBank = BU.uBank;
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
  overdrive() {
    this.jump = 1.6;
    this.noiseHit(1.3, 'bandpass', 180, 4200, 0.7, 0.8);
    this.tone('sawtooth', 55, 220, 0.9, 0.16);
    this.tone('square', 440, 880, 0.25, 0.08, 0.05);
  },
  charge() {
    this.tone('sawtooth', 70, 520, 0.9, 0.14);
    this.tone('sine', 600, 1900, 0.85, 0.08);
    this.noiseHit(0.9, 'bandpass', 300, 5000, 0.35, 1.2);
  },
  heal() {
    this.tone('triangle', 660, 660, 0.1, 0.14);
    this.tone('triangle', 880, 880, 0.1, 0.14, 0.08);
    this.tone('triangle', 1320, 1320, 0.18, 0.14, 0.16);
  },
  smash() {
    this.noiseHit(0.35, 'lowpass', 4200, 200, 0.6, 0.8);
    this.tone('square', 180, 60, 0.18, 0.12);
  },
  boom() { this.noiseHit(0.9, 'lowpass', 2400, 120, 0.8, 0.7); this.tone('sine', 70, 32, 0.7, 0.5); },
  bump() {
    this.noiseHit(0.55, 'lowpass', 3200, 140, 0.85, 0.8);
    this.noiseHit(0.2, 'highpass', 5200, 1600, 0.35, 0.7);
    this.tone('sine', 130, 42, 0.45, 0.55);
  },
  scrape() { this.noiseHit(0.12, 'bandpass', 2600, 1800, 0.12, 2); },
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
const sunV = new THREE.Vector3(), Y_AXIS = new THREE.Vector3(0, 1, 0);
function drawFx(dt, inten, split) {
  const w = fx.width, h = fx.height;
  fxc.clearRect(0, 0, w, h);
  if (inten < 0.02) return;
  const V = toWorld(camState.x, 1.2, 400);
  vp.set(V.x, V.y, V.z).project(camera);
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
  // 콤보 부스트: 화면 가운데로 모이는 굵은 집중선
  if (odAmt > 0.05) {
    fxc.globalAlpha = clamp(odAmt * 0.55, 0, 0.6);
    fxc.lineWidth = 2 + odAmt * 3;
    fxc.strokeStyle = 'rgba(255,220,160,1)';
    fxc.beginPath();
    for (const s of streaks) {
      if (s.on > odAmt) continue;
      const r0 = s.r * 0.72 * R, r1 = r0 + s.len * 2.4 * R;
      const ca = Math.cos(s.a), sa = Math.sin(s.a);
      fxc.moveTo(cx + ca * r0, cy + sa * r0);
      fxc.lineTo(cx + ca * r1, cy + sa * r1);
    }
    fxc.stroke();
  }
  fxc.globalAlpha = 1;
}

/* ---------- state ---------- */

let state = 'title';
let runT = 0, dist = 0, kmh = 240, topKmh = 0, nearCount = 0;
let combo = 0, comboT = 0, comboKmh = 0, comboBoost = 0, bestCombo = 0;
let od = 0, odT = 0, odAmt = 0, smash = 0, smashTotal = 0;
let chargeT = 0, releaseT = 0, darkAmt = 0;
let px = 0, vx = 0, playerZ = 0, gauge = 0.35, boostAmt = 0, boosting = false, boostHeld = false;
let slowT = 0, hitstop = 0, dyingT = 0, flashA = 0, tierIdx = 0, prevKmhShown = -1;
let hits = 0, pen = 0, invT = 0, scrapeT = 0, brakeAmt = 0;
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
courseReset(0);
try { if (localStorage.getItem('graze.mute') === '1') setMute(true); } catch { /* 무시 */ }

function show(id) {
  for (const s of ['scrTitle', 'scrPause', 'scrOver']) $(s).hidden = s !== id;
  $('hud').hidden = !(state === 'play' || state === 'pause' || state === 'dying');
  $('btnPause').hidden = state !== 'play';
  $('btnBoost').classList.toggle('show', state === 'play');
}

function updateLives() {
  const el = $('hudLives'), left = Math.max(0, LIVES - hits);
  el.replaceChildren(...Array.from({ length: LIVES }, (_, i) => {
    const p = document.createElement('i');
    p.className = i < left ? 'pip on' : 'pip';
    return p;
  }));
  el.setAttribute('aria-label', `남은 기회 ${left}`);
}
updateLives();

function reset() {
  clearCars();
  waveZ = -90; prevFree = [0, 1, 2, 3];
  hits = 0; pen = 0; invT = 0; scrapeT = 0; brakeAmt = 0;
  updateLives();
  runT = AUTO && qs.has('warp') ? parseFloat(qs.get('warp')) || 0 : 0;
  dist = 0; topKmh = 0; nearCount = 0;
  combo = 0; comboT = 0; comboKmh = 0; comboBoost = 0; bestCombo = 0;
  od = AUTO && qs.has('od') ? 0.97 : 0; odT = 0; odAmt = 0; smash = 0; smashTotal = 0;
  chargeT = 0; releaseT = 0; darkAmt = 0;
  items.length = 0; itemTimer = AUTO && qs.has('item') ? 0 : rand(12, 18);
  showCombo();
  px = 0; vx = 0; playerZ = 0; gauge = 0.35; boostAmt = 0; boosting = false;
  slowT = 0; hitstop = 0; dyingT = 0; tierIdx = 0;
  while (tierIdx < TIERS.length && baseKmh(runT) >= TIERS[tierIdx][0]) tierIdx++;
  kmh = baseKmh(runT);
  courseReset(trackS);
  spawnTraffic();
  craft.visible = true;
  debrisMesh.visible = false;
  $('speedBox').classList.remove('hot');
  $('hudNear').textContent = '0';
}

function start() {
  if (state === 'play') return;
  audio.init();
  audio.resume();
  state = 'play';
  reset();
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
  $('oCombo').textContent = `×${bestCombo}`;
  $('oSmash').textContent = `${smashTotal}대`;
  $('oBest').textContent = `${fmt(Math.max(dist, b.dist))} m`;
  $('oNew').hidden = !isNew;
}

function popText(main, sub = '', cls = '') {
  const p = $('pop');
  $('popMain').textContent = main;
  $('popSub').textContent = sub;
  $('popSub').hidden = !sub;
  p.className = `pop ${cls}`;
  void p.offsetWidth;
  p.classList.add('on');
}
const comboEl = $('combo'), comboNum = $('comboNum'), comboKmhEl = $('comboKmh'), comboBar = $('comboBar'), comboLabel = $('comboLabel');
function showCombo(bump = false) {
  comboEl.hidden = combo < 2;
  comboNum.textContent = `×${combo}`;
  comboKmhEl.textContent = `+${fmt(comboKmh)} km/h`;
  comboEl.classList.toggle('hot', combo >= 10);
  comboLabel.textContent = COMBO_TIERS.find(([n]) => combo >= n)[1];
  if (bump) {
    comboEl.classList.remove('bump');
    void comboEl.offsetWidth;
    comboEl.classList.add('bump');
  }
}
function breakCombo() {
  if (combo >= 2) popText(`콤보 ×${combo}`, '콤보가 끊겼다', 'g3');
  combo = 0; comboT = 0; comboKmh = 0;
  showCombo();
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
  const g = Math.max(0, r.minGap);
  const gi = GRADES.findIndex((x) => r.minGap < x.max);
  const gr = GRADES[gi];
  combo = comboT > 0 ? combo + 1 : 1;
  comboT = COMBO_WINDOW;
  bestCombo = Math.max(bestCombo, combo);
  // 콤보가 길수록 한 번에 붙는 속도가 커진다
  comboKmh = Math.min(COMBO_MAX_KMH, comboKmh + gr.kmh * (1 + 0.1 * (combo - 1)));
  const gain = gr.gauge + 0.01 * Math.min(combo, 10);
  gauge = Math.min(1, gauge + gain);
  const power = 1 - gi / (GRADES.length - 1);
  if (odT <= 0 && chargeT <= 0) {
    od = Math.min(1, od + (0.05 + 0.04 * power) * (1 + 0.08 * Math.min(combo, 15)));
    if (od >= 1) startCharge();
  }
  slowT = 0.1 + 0.08 * power;
  flashA = Math.max(flashA, (reduced ? 0.06 : 0.16) + 0.14 * power);
  $('flash').style.background = gi <= 1 ? '#fff3d6' : '#e9f7ff';
  camState.trauma = Math.min(1, camState.trauma + 0.18 + 0.15 * power);
  camState.punch += 3 + 3 * power;
  audio.whoosh(1 + power * 0.6);
  if (gi <= 1) audio.tone('triangle', 880, gi === 0 ? 1760 : 1320, 0.14, 0.1);
  popText(gr.name, `${gi === 0 ? '접촉' : `${g.toFixed(2)} m`} · 부스트 +${Math.round(gain * 100)}%${combo > 1 ? ` · 콤보 ×${combo}` : ''}`, gr.cls);
  $('hudNear').textContent = String(nearCount);
  if (chargeT > 0) popText('COMBO BOOST', '충전 중', 'g0');
  showCombo(true);
  for (let i = 0; i < 10 + 10 * power; i++) emitSpark(px + r.side * PW, rand(0.3, 0.8), playerZ + rand(-1.5, 1), r.side);
}

// 발동 직전: 슬로우, 화면 어둡게, 노즐로 빛이 모인다
function startCharge() {
  chargeT = CHARGE_TIME; od = 1;
  invT = Math.max(invT, 0.6);
  chg.forEach(seedChg);
  audio.charge();
}
// 모은 빛을 터뜨리며 튀어 나간다
function launchOD() {
  startOD();
  releaseT = 0.35;
  for (const [nx, ny, nz] of NOZZLES) {
    for (let i = 0; i < 16; i++) emitSpark(px + nx, ny, playerZ + nz, rnd() < 0.5 ? -1 : 1);
  }
  camState.back += 3.5;
  playerZ -= 2.5;
  hitstop = 0.05;
}
function pickLife() {
  audio.heal();
  flashA = Math.max(flashA, reduced ? 0.12 : 0.4);
  $('flash').style.background = '#d8ffe4';
  camState.punch += 3;
  if (hits > 0) {
    hits--;
    updateLives();
    popText('기회 +1', `남은 기회 ${LIVES - hits}`, 'life');
  } else {
    gauge = 1;
    popText('기회 가득', '대신 부스트 100%', 'life');
  }
  const lv = $('hudLives').parentElement;
  lv.classList.remove('gain');
  void lv.offsetWidth;
  lv.classList.add('gain');
}
function startOD() {
  odT = OD_TIME; od = 1; smash = 0;
  invT = 0;
  fireShock(true);
  flashA = reduced ? 0.3 : 0.9;
  $('flash').style.background = '#ffe3a8';
  camState.trauma = Math.min(1, camState.trauma + 0.6);
  camState.punch += 14;
  audio.overdrive();
  const t = $('tier');
  $('tierNum').textContent = 'COMBO BOOST';
  $('tierName').textContent = `+${fmt(OD_KMH)} km/h · 앞차를 날려라`;
  t.classList.remove('on');
  void t.offsetWidth;
  t.classList.add('on');
}
function endOD() {
  odT = 0; od = 0;
  invT = 1;
  popText('COMBO BOOST 끝', `${smash}대 날림`, 'g1');
}
// 콤보 부스트 중 닿은 차는 멀리 날아간다
function smashCar(c) {
  const side = c.x >= px ? 1 : -1;
  c.hit = true; c.judged = true; c.smashed = true;
  c.vx = side * rand(22, 40); c.vy = rand(10, 20);
  c.wy = rand(-10, 10); c.wr = side * rand(4, 9);
  c.ms = TRAFFIC_MS * 0.5;
  smash++; smashTotal++;
  for (let i = 0; i < 18; i++) emitSpark(c.x - side * 0.8, rand(0.3, 1.2), c.z + rand(-1, 1), side);
  camState.trauma = Math.min(1, camState.trauma + 0.25);
  camState.punch += 2;
  flashA = Math.max(flashA, reduced ? 0.08 : 0.25);
  audio.smash();
  popText(`SMASH ×${smash}`, '', 'gx');
}

// 다른 차와 부딪힘: 두 번까지는 크게 느려지기만 한다
function hitCar(c) {
  hits++;
  const side = c.x > px ? 1 : -1;
  c.hit = true; c.judged = true;
  c.vx = side * rand(7, 12); c.vy = rand(4, 7);
  c.wy = -side * rand(2.5, 5); c.wr = side * rand(1, 3);
  c.ms = Math.max(c.ms, (kmh / 3.6) * 0.8);
  for (let i = 0; i < 26; i++) emitSpark(px + side * PW, rand(0.3, 1.1), playerZ + rand(-2, 0.5), side);
  updateLives();
  if (hits >= LIVES) { crash(); return; }
  pen = 0.62;
  invT = 1.5;
  boosting = false; boostAmt *= 0.3;
  gauge = Math.max(0, gauge - 0.15);
  vx = -side * 9;
  breakCombo();
  hitstop = 0.06; slowT = 0;
  flashA = reduced ? 0.25 : 0.7;
  $('flash').style.background = '#ffcfbf';
  camState.trauma = Math.min(1, camState.trauma + 0.75);
  camState.punch -= 9;
  audio.bump();
  popText('충돌', `남은 기회 ${LIVES - hits} · 크게 감속`, 'bad');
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
  let target = px, bestScore = -1e9;
  for (const lx of LANES) {
    let near = 600;
    for (const c of cars) {
      if (c.hit || c.z > playerZ + 4 || c.z < -600) continue;
      if (Math.abs(c.x - lx) < 2.6 || (c.changing && Math.abs(c.tx - lx) < 2.6)) near = Math.min(near, -c.z);
    }
    const score = near - Math.abs(lx - px) * 4;
    if (score > bestScore) { bestScore = score; target = lx; }
  }
  if (qs.has('graze')) {
    // 확인용: 가장 가까운 앞차 옆을 지정한 간격으로 스친다
    let nz = 1e9;
    for (const c of cars) if (!c.hit && c.z < playerZ && -c.z < nz) { nz = -c.z; target = c.x + (c.x > 0 ? -1 : 1) * (CAR_HW + PW + parseFloat(qs.get('graze'))); }
  }
  if (qs.get('item') === '1') {
    let nz = 400;
    for (const it of items) if (it.z < playerZ && -it.z < nz) { nz = -it.z; target = it.x; }
  }
  if (qs.has('ram')) {
    let nz = 1e9;
    for (const c of cars) if (!c.hit && c.z < playerZ && -c.z < nz) { nz = -c.z; target = c.x; }
  }
  const drift = -curvAt(trackS) * (kmh / 3.6) * DRIFT;
  return clamp((target - px) * 0.5 - drift / latSpeed(kmh), -1, 1);
}

function moveWorld(dz, dt) {
  for (const r of rocks) {
    r.z += dz;
    if (r.z - r.d / 2 > NEAR) placeRock(r);
  }
  for (const g of ROCK_GROUPS) g.frontier += dz;
  trackS += dz;
  heading += curvAt(trackS) * dz;
  extendCourse(trackS);
  moveCars(dz, dt);
  postTotal += dz;
  postPhase = postTotal % POST_SP;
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
  let want = boostHeld || keys.has('Space') || keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('KeyW') || keys.has('ArrowUp') || touchBoost;
  // S·↓ 를 누르고 있으면 감속
  brakeAmt = damp(brakeAmt, keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0, 6, dt);
  if (AUTO) { steer = autopilot(); want = want || (qs.has('boost') && gauge > 0.25) || boosting; }
  const was = boosting;
  if (invT > 0) invT -= dt;
  boosting = want && invT < 0.9 && gauge > (boosting ? 0 : 0.08);
  if (boosting && !was) onBoostStart(false);
  if (boosting) gauge = Math.max(0, gauge - dt * 0.32);
  else gauge = Math.min(1, gauge + dt * 0.012);
  boostAmt = damp(boostAmt, boosting ? 1 : 0, boosting ? 5 : 2.2, dt);
  pen = damp(pen, 0, 0.6, dt);
  if (odT > 0) {
    odT -= dt;
    od = Math.max(0, odT / OD_TIME);
    pen = 0;
    if (odT <= 0) endOD();
  }
  odAmt = damp(odAmt, odT > 0 ? 1 : 0, odT > 0 ? 3.5 : 1.2, dt);
  comboBoost = damp(comboBoost, comboKmh, comboKmh > comboBoost ? 2.5 : 1.2, dt);
  kmh = Math.max((base + boostAmt * BOOST_KMH + comboBoost + odAmt * OD_KMH) * (1 - pen) * (1 - 0.3 * brakeAmt), Math.min(base, TRAFFIC_KMH + 60));
  topKmh = Math.max(topKmh, kmh);
  const ms = kmh / 3.6;
  const dz = ms * dt;
  dist += dz;

  // 코너에서는 바깥으로 밀린다
  const drift = -curvAt(trackS) * ms * DRIFT;
  const maxLat = latSpeed(kmh);
  vx = damp(vx, steer * maxLat + drift, 9, dt);
  px += vx * dt;
  let wall = 0;
  if (px > LIMIT) { px = LIMIT; vx = Math.min(vx, 0); wall = 1; }
  if (px < -LIMIT) { px = -LIMIT; vx = Math.max(vx, 0); wall = -1; }
  if (wall && odT <= 0 && (drift * wall > 1.5 || steer * wall > 0.5)) {
    // 벽을 긁으면 조금씩 느려진다
    pen = Math.min(0.3, pen + dt * 0.35);
    camState.trauma = Math.min(0.5, camState.trauma + dt * 1.5);
    if (rnd() < 0.8) emitSpark(px + wall * PW, rand(0.2, 0.7), playerZ + rand(-1.5, 1), wall);
    scrapeT -= dt;
    if (scrapeT <= 0) { audio.scrape(); scrapeT = 0.09; }
  }
  playerZ = damp(playerZ, -boostAmt * 0.9 - odAmt * 2, 4, dt);

  moveWorld(dz, dt);

  const pf = playerZ + ZF, pb = playerZ + ZB;
  itemTimer -= dt;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.z > pf - 1.2 && it.z - dz < pb + 1.2 && Math.abs(px - it.x) < 1.8) {
      items.splice(i, 1);
      pickLife();
    }
  }
  for (const c of cars) {
    if (c.hit) continue;
    if (odT > 0) {
      if (c.z + CAR_L / 2 > pf - 30 && c.z - CAR_L / 2 < pb + 1) smashCar(c);
      continue;
    }
    const zPrev = c.z - (dz - c.ms * dt);
    if (c.z + CAR_L / 2 > pf && zPrev - CAR_L / 2 < pb) {
      const gap = Math.abs(px - c.x) - (CAR_HW + PW);
      const zHit = c.z + CAR_HIT_L / 2 > pf + 0.4 && zPrev - CAR_HIT_L / 2 < pb - 0.3;
      if (gap < -HIT_SLACK && zHit && invT <= 0) {
        hitCar(c);
        if (state !== 'play') return;
        continue;
      }
      if (gap < c.minGap) { c.minGap = gap; c.side = c.x > px ? 1 : -1; }
      if (gap < GRAZE && rnd() < 0.6) emitSpark(px + c.side * PW, rand(0.3, 0.8), playerZ + rand(-1.5, 1), c.side);
    }
    if (!c.judged && c.z - CAR_L / 2 > pb) {
      c.judged = true;
      if (c.minGap < GRAZE && invT <= 0) nearMiss(c);
    }
  }

  if (comboT > 0 && odT <= 0 && chargeT <= 0) {
    comboT -= dt;
    if (comboT <= 0) breakCombo();
  }
  while (tierIdx < TIERS.length && kmh >= TIERS[tierIdx][0]) {
    const [v, name] = TIERS[tierIdx++];
    if (odT <= 0) tierPop(v, name);
    if (v >= 1225) { fireShock(true); flashA = Math.max(flashA, reduced ? 0.15 : 0.6); audio.boom(); camState.trauma = Math.min(1, camState.trauma + 0.5); }
  }
}

function updateDying(dt, dtR) {
  dyingT += dtR;
  kmh = damp(kmh, 0, 2.2, dt);
  const dz = (kmh / 3.6) * dt;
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

  let s = 0, l = 0, rl = 0;
  const wraps = Math.floor(postTotal / POST_SP);
  for (let i = 0; i < POST_N; i++) {
    const z = NEAR - i * POST_SP + postPhase;
    for (const sx of [-1, 1]) {
      put(structMesh, s++, sx * 11.9, 0, z, 0.22, 2.7, 0.22);
      put(lampMesh, l++, sx * 11.75, 2.75, z, 0.55, 0.14, 0.3);
      put(railMesh, rl, sx * RAIL_X, 0, z - POST_SP / 2, 0.3, 0.75, POST_SP - 0.25);
      tint(railMesh, rl++, RAIL_C[(i + wraps) & 1]);
    }
  }
  finish(railMesh, rl);

  let cn = 0;
  for (let ss = Math.ceil((trackS - 30) / SIGN_SP) * SIGN_SP; ss < trackS + 900 && cn < 64; ss += SIGN_SP) {
    const k = curvAt(ss);
    if (Math.abs(k) < 0.0009) continue;
    put(chevMesh, cn++, (k > 0 ? -1 : 1) * 12.7, 1.55, -(ss - trackS), (k > 0 ? 1 : -1) * 2.4, 1.2, 1);
  }
  finish(chevMesh, cn);
  for (let i = 0; i < ARCH_N; i++) {
    const z = NEAR - 30 - i * ARCH_SP + archPhase;
    put(structMesh, s++, -12.9, 0, z, 1.2, 10.5, 1.4);
    put(structMesh, s++, 12.9, 0, z, 1.2, 10.5, 1.4);
    put(structMesh, s++, 0, 9.6, z, 27, 1.2, 1.4);
    put(lampMesh, l++, 0, 9.55, z + 0.75, 24, 0.16, 0.12);
  }
  finish(structMesh, s);
  finish(lampMesh, l);

  drawCars();
  drawItems();
}

function drawItems() {
  let n = 0, g = 0;
  for (const it of items) {
    if (it.z < FAR - 40) continue;
    const y = 1.3 + Math.sin(camState.t * 3 + it.t) * 0.15;
    ce.set(0, camState.t * 2.4 + it.t, 0);
    cq.setFromEuler(ce);
    cv.set(it.x, y, it.z);
    cm.compose(cv, cq, ONE);
    pm.makeScale(0.38, 1.3, 0.38).premultiply(cm);
    pm.toArray(itemMesh.instanceMatrix.array, n++ * 16);
    pm.makeScale(1.3, 0.38, 0.38).premultiply(cm);
    pm.toArray(itemMesh.instanceMatrix.array, n++ * 16);
    put(itemGlowMesh, g++, it.x, 0.03, it.z, 2.4, 0.04, 2.4);
    put(itemGlowMesh, g++, it.x, 3.5, it.z, 0.12, 7, 0.12);
  }
  finish(itemMesh, n);
  finish(itemGlowMesh, g);
}

const cm = new THREE.Matrix4(), pm = new THREE.Matrix4(), cq = new THREE.Quaternion(), ce = new THREE.Euler(), cv = new THREE.Vector3(), ONE = new THREE.Vector3(1, 1, 1);
function drawCars() {
  let nb = 0, nd = 0, nl = 0;
  const blinkOn = ((camState.t / 0.26) | 0) % 2 === 0;
  for (const c of cars) {
    if (c.z < FAR - 60) continue;
    ce.set(0, c.yaw, c.roll);
    cq.setFromEuler(ce);
    cv.set(c.x, c.y, c.z);
    cm.compose(cv, cq, ONE);
    for (let p = 0; p < CAR_PARTS.length; p++) {
      if (p === SPOILER && !c.spoiler) continue;
      const [mi, x, y, z, w, h, len] = CAR_PARTS[p];
      pm.makeScale(w, h, len).setPosition(x, y, z).premultiply(cm);
      if (mi === 0) { pm.toArray(carBodyMesh.instanceMatrix.array, nb * 16); tint(carBodyMesh, nb++, c.color); }
      else { pm.toArray(carDarkMesh.instanceMatrix.array, nd * 16); tint(carDarkMesh, nd++, p === 2 ? GLASS_C : TIRE_C); }
    }
    const sig = c.change && c.z > -420 ? (c.change > 0 ? 1 : 0) : -1;
    for (let p = 0; p < CAR_LIGHTS.length; p++) {
      const [x, y, z, w, h, len] = CAR_LIGHTS[p];
      pm.makeScale(w, h, len).setPosition(x, y, z).premultiply(cm);
      pm.toArray(carLightMesh.instanceMatrix.array, nl * 16);
      tint(carLightMesh, nl++, p === sig && blinkOn ? SIGNAL_C : c.hit ? TAIL_DIM : TAIL_C);
    }
  }
  finish(carBodyMesh, nb);
  finish(carDarkMesh, nd);
  finish(carLightMesh, nl);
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
  const fovT = (reduced ? 65 + 18 * kf : 65 + 28 * kf) + 12 * boostAmt + 22 * odAmt * rm + camState.punch * rm + 22 * portrait;
  camState.fov = damp(camState.fov, Math.min(fovT, 110 + 14 * portrait), 5, dtR);
  camera.fov = camState.fov;
  camera.updateProjectionMatrix();

  camState.x = damp(camState.x, px * lerp(0.85, 0.98, portrait), 6, dtR);
  camState.back = damp(camState.back, 6.0 + 0.5 * k + 0.6 * boostAmt + 1.2 * odAmt + 3.2 * portrait, 3, dtR);
  const up = 2.6 + 0.15 * k - 0.75 * boostAmt + 0.9 * portrait;

  camState.t += dtR;
  camState.trauma = Math.max(0, camState.trauma - 1.3 * dtR);
  const tr = camState.trauma * camState.trauma;
  const st = camState.t * 34;
  const amp = (state === 'play' || state === 'dying' ? 0.008 + 0.05 * k * k + 0.035 * boostAmt + 0.07 * odAmt : 0.004) + tr * 0.6;
  const sx = pnoise(st, 1) * amp * rm, sy = pnoise(st * 1.13, 2) * amp * rm;
  // 코너에서는 노면 기울기만큼 카메라도 기운다
  const k0 = curvAt(trackS);
  camera.position.set(camState.x + sx, up + sy - BANK * k0 * clamp(camState.x, -14, 14), camState.back);
  const L = toWorld(camState.x * 0.85 + px * 0.15, 1.1 - 0.15 * boostAmt, 40);
  camera.lookAt(L.x, L.y, L.z);
  camera.rotateZ(-Math.atan(BANK * k0) * 0.85 - vx * 0.006 + pnoise(st * 0.8, 3) * tr * 0.08 * rm);
  sky.position.copy(camera.position);
}

/* ---------- loop ---------- */

const tachFill = $('tachFill'), odFill = $('odFill'), odTxt = $('odTxt'), odGauge = $('odGauge'), odFrame = $('odFrame');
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
  if (chargeT > 0 && state === 'play') {
    chargeT -= dtR;
    ts = Math.min(ts, 0.18);
    if (chargeT <= 0) { chargeT = 0; launchOD(); }
  }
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
  const alive = state !== 'dying' && state !== 'over';
  craft.visible = alive && !(invT > 0 && chargeT <= 0 && odT <= 0 && state === 'play' && ((invT / 0.08) | 0) % 2 === 0);
  if (alive) {
    craft.position.set(px, 0.16 + Math.sin(now / 160) * 0.03 + (state === 'play' ? Math.sin(now / 9) * 0.012 * k : 0), playerZ);
    craft.rotation.z = damp(craft.rotation.z, clamp(-vx * 0.025, -0.45, 0.45), 10, dtR);
    craft.rotation.y = damp(craft.rotation.y, clamp(-vx * 0.006, -0.15, 0.15), 10, dtR);
    craft.rotation.x = damp(craft.rotation.x, boostAmt * 0.04, 6, dtR);
    const flick = 0.85 + Math.random() * 0.3;
    flames.forEach((f) => {
      const r = f.userData.r * (1 + boostAmt * 0.5);
      f.scale.set(r, r, (0.7 + ms * 0.005 + boostAmt * 1.8 + odAmt * 3) * flick);
    });
    flameMat.uniforms.uAlpha.value = 0.7 + boostAmt * 0.2;
    const tl = 1 + ms * 0.06;
    trails.forEach((t) => t.scale.set(0.035, 0.035, tl));
    trailMat.opacity = clamp((kmh - 500) / 700, 0, 0.45) + boostAmt * 0.2;
    glowCard.visible = true;
    glowCard.position.set(px, 0.03, playerZ + 0.8);
    glowCard.material.opacity = 0.22 + boostAmt * 0.35;
  } else glowCard.visible = false;

  // 충전: 노즐로 빛 알갱이가 모이고, 고리가 좁혀 들어온다
  const ca = chargeT > 0 ? 1 - chargeT / CHARGE_TIME : 0;
  if (chargeT > 0) {
    let n = 0;
    for (const p of chg) {
      const [nx, ny, nz] = NOZZLES[p.n];
      const ddx = nx - p.x, ddy = ny - p.y, ddz = nz - p.z, d = Math.hypot(ddx, ddy, ddz);
      const sp = (5 + 22 * ca) * p.s * dtR;
      if (d < 0.12 || sp >= d) seedChg(p);
      else { p.x += (ddx / d) * sp; p.y += (ddy / d) * sp; p.z += (ddz / d) * sp; }
      put(chargeMesh, n++, p.x, p.y, p.z, 0.035, 0.035, 0.06 + 0.18 * ca);
    }
    finish(chargeMesh, n);
  } else if (chargeMesh.count) finish(chargeMesh, 0);
  if (releaseT > 0) releaseT -= dtR;
  chargeGlows.forEach((m) => {
    m.visible = ca > 0 || releaseT > 0;
    const sc = ca > 0 ? (0.06 + 0.42 * ca * ca) * (0.85 + Math.random() * 0.3) : 0.6 * Math.max(0, releaseT / 0.35);
    m.scale.setScalar(Math.max(sc, 0.001));
  });
  chargeRings.forEach((m, i) => {
    m.visible = ca > 0;
    const ph = (ca * 2.5 + i * 0.5) % 1;
    m.scale.setScalar(0.2 + 2.8 * (1 - ph));
    m.material.opacity = ph * 0.8;
  });
  darkAmt = damp(darkAmt, chargeT > 0 ? 0.8 * (reduced ? 0.6 : 1) : 0, chargeT > 0 ? 12 : 6, dtR);

  buildTrack();
  if (state !== 'pause') {
    drawWorld();
    drawFxMeshes(dtR, ms);
  }
  updateCamera(dtR);
  sky.rotation.y = heading;
  sunV.copy(SUN_LIGHT).applyAxisAngle(Y_AXIS, heading);
  sun.position.copy(sun.target.position).addScaledVector(sunV, 320);

  // 화면 효과 세기
  const rm = reduced ? 0.35 : 1;
  const inten = (clamp((kmh - 450) / 750, 0, 1) * 0.65 + boostAmt * 0.5 + odAmt * 0.7) * rm;
  const allowBlur = quality >= 2 && !reduced;
  SU.uBlur.value = allowBlur ? clamp(k * 0.05 + boostAmt * 0.06 + odAmt * 0.08, 0, 0.2) : 0;
  SU.uCA.value = allowBlur ? boostAmt * 0.006 + odAmt * 0.012 + (slowT > 0 ? 0.008 : 0) : 0;
  SU.uVig.value = 0.25 + 0.25 * k + 0.15 * boostAmt;
  SU.uVigR.value = 0.6 - 0.25 * k - 0.1 * boostAmt;
  const V = toWorld(camState.x, 1.2, 400);
  vp.set(V.x, V.y, V.z).project(camera);
  SU.uCenter.value.set(vp.x * 0.5 + 0.5, vp.y * 0.5 + 0.5);
  SU.uDark.value = darkAmt;
  if (darkAmt > 0.001) {
    const C = toWorld(px, 0.5, -(playerZ + 1.4));
    vp.set(C.x, C.y, C.z).project(camera);
    SU.uDarkC.value.set(vp.x * 0.5 + 0.5, vp.y * 0.5 + 0.5);
  }
  fx.style.opacity = (1 - darkAmt).toFixed(3);
  if (screenShock < 1) {
    screenShock += dtR / 0.55;
    vp.set(px, 0.6, playerZ).project(camera);
    SU.uShockC.value.set(vp.x * 0.5 + 0.5, vp.y * 0.5 + 0.5);
    SU.uShock.value = screenShock * 1.1;
    SU.uShockAmt.value = screenShockAmt * (1 - screenShock);
  } else SU.uShockAmt.value = 0;
  bloom.enabled = quality >= 1;

  drawFx(dtR, state === 'pause' ? 0 : inten, allowBlur ? Math.max(boostAmt, odAmt) : 0);
  flashA = damp(flashA, 0, 9, dtR);
  flashEl.style.opacity = flashA.toFixed(3);

  if (!hud.hidden) {
    const shown = Math.round(kmh);
    if (shown !== prevKmhShown) { hudKmh.textContent = fmt(shown); prevKmhShown = shown; }
    hudDist.textContent = `${dist.toLocaleString('ko-KR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} m`;
    const j = reduced ? 0 : (k * k * 2.2 + boostAmt * 1.5 + odAmt * 5);
    kmhBox.style.transform = j > 0.05 ? `translate(${((Math.random() - 0.5) * j).toFixed(2)}px, ${((Math.random() - 0.5) * j).toFixed(2)}px)` : '';
    speedBox.classList.toggle('hot', kmh >= 1000);
    hud.classList.toggle('split', boostAmt > 0.4 && !reduced);
    if (combo >= 2) comboBar.style.transform = `scaleX(${clamp(comboT / COMBO_WINDOW, 0, 1).toFixed(3)})`;
    gaugeFill.style.transform = `scaleX(${gauge.toFixed(3)})`;
    gaugeEl.classList.toggle('full', gauge > 0.99);
    gaugeTxt.textContent = `${Math.round(gauge * 100)}%`;
    tachFill.style.strokeDashoffset = (100 * (1 - clamp(kmh / 2400, 0, 1))).toFixed(1);
    odFill.style.transform = `scaleX(${od.toFixed(3)})`;
    odTxt.textContent = chargeT > 0 ? 'READY' : odT > 0 ? `${odT.toFixed(1)}초` : `${Math.round(od * 100)}%`;
    odGauge.classList.toggle('full', odT > 0 || chargeT > 0);
    // 콤보 부스트 중에는 UI도 같이 달린다
    const on = odAmt > 0.25 && state === 'play';
    hud.classList.toggle('od', on);
    speedBox.classList.toggle('od', on);
    odFrame.style.opacity = (odAmt * (reduced ? 0.4 : 1)).toFixed(3);
    const hj = reduced ? 0 : odAmt * 3;
    hud.style.transform = hj > 0.1 ? `translate(${((Math.random() - 0.5) * hj).toFixed(2)}px, ${((Math.random() - 0.5) * hj).toFixed(2)}px)` : '';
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

const GAME_KEYS = new Set(['KeyA', 'KeyD', 'KeyW', 'KeyS', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'ShiftLeft', 'ShiftRight', 'Space']);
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
        state = 'over'; start(); runT = 100; kmh = baseKmh(runT); invT = 99;
        for (let i = 0; i < 90; i++) updatePlay(1 / 60);
        if (name === 'boost') { gauge = 1; boostHeld = true; for (let i = 0; i < 40; i++) updatePlay(1 / 60); }
        invT = 0;
        if (state !== 'play') throw new Error('crashed while preparing');
      } else if (name === 'over') {
        state = 'over'; start(); runT = 60; for (let i = 0; i < 30; i++) updatePlay(1 / 60);
        crash(); for (let i = 0; i < 80; i++) updateDying(1 / 60, 1 / 60);
      } else throw new Error(`unknown state ${name}`);
      return { state: name };
    },
  };
  Object.defineProperty(window, '__THREE_GAME_DIAGNOSTICS__', {
    get: () => ({ state, kmh: Math.round(kmh), dist: Math.round(dist), cars: cars.length, hits, items: items.length, charge: chargeT > 0, curv: curvAt(trackS), bend300: Math.round(toWorld(0, 0, 300).x), quality, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles }),
  });
}

scene.traverse((o) => {
  if (!o.isMesh) return;
  for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
    if (!m.isShaderMaterial) m.onBeforeCompile = bindBend;
  }
  if (o.castShadow) o.customDepthMaterial = bendDepth;
});

if (AUTO) start();
requestAnimationFrame(frame);
