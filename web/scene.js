// scene.js - the 3D universe for the universe page.
// Contract: createScene(container, { onSelect, onHover }) -> { setData, focus, explode, setPaused, dispose }.
// Everything shared (geometry, materials, textures) to stay light on an integrated GPU.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const TAU = Math.PI * 2;

// ---- palette ----------------------------------------------------------------
const SESSION_COLOR = {
  claude: 0xa9705c,   // clay
  opencode: 0x5b7496, // slate blue
  agy: 0x7c9083,      // grey green
};
const SESSION_FALLBACK = 0x74808f;
const SWARM_COLOR = 0x8a86b4;
const SWARM_RING_COLOR = 0x9fb4d9;
const STAR_COLOR = 0xdce8ff;
const STAR_GLOW_COLOR = 0xbfd6ff;

const NOTE_HEX = {
  gold: 0xffd166,
  pink: 0xff5d8f,
  cyan: 0x4de1ff,
  lime: 0xb8f34a,
  orange: 0xff9f43,
  violet: 0xb388ff,
};

const SESSION_R_MIN = 0.15;
const SESSION_R_MAX = 0.70;
const AGY_RADIUS = 0.22;
const SWARM_RADIUS = 0.52;
const NOTE_RADIUS = 0.60;
const NOTE_DONE_RADIUS = 0.44;
const MAX_MOONS = 12;

// A session share is a fraction of one tool's weight; 6% reaches the max radius.
const SESSION_SHARE_FULL = 0.06;

// orbit layout constants (world units)
const ORBIT_BASE = 2.0;
const ORBIT_SPAN = 4.8;
const ORBIT_STEP_MAX = 0.36;
const SYSTEM_MARGIN = 11.0;
const FREE_ORBIT_BASE = 2.4;
const FREE_ORBIT_STEP = 0.92;

const MAX_PARTICLES = 240;
const FLASH_POOL = 6;
const EXPLODE_PARTICLES = 34;
const EXPLODE_DURATION = 0.85;
const REDUCED_EXPLODE_DURATION = 0.4;
const FOCUS_DURATION = 0.9;

// overview camera fit: content fills this fraction of the viewport in the binding axis
const VIEW_FILL = 0.86;
const CAM_SIN_E = 0.58;
const CAM_COS_E = Math.sqrt(1 - CAM_SIN_E * CAM_SIN_E);
const LABEL_SCALE_PER_ASPECT_DIST = 0.0116; // label world width = LABEL_W * dist * aspect * this
const LABEL_MIN_SCALE = 0.22;

// ---- deterministic helpers --------------------------------------------------
function hash32(str, seed) {
  let h = (seed >>> 0) || 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 13;
  }
  h ^= h >>> 16;
  return h >>> 0;
}
function hash01(str, key) {
  return hash32(str + '|' + key, 0x9e3779b9) / 4294967296;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function isFiniteNumber(v) { return typeof v === 'number' && isFinite(v); }

function sessionRadius(p) {
  if (p.tool === 'agy') return AGY_RADIUS;
  const share = isFiniteNumber(p.share) ? clamp(p.share, 0, 1) : 0;
  const t = Math.cbrt(clamp(share / SESSION_SHARE_FULL, 0, 1));
  return SESSION_R_MIN + (SESSION_R_MAX - SESSION_R_MIN) * t;
}

// ---- DOM helpers -------------------------------------------------------------
function makeTooltip() {
  const el = document.createElement('div');
  el.style.cssText = [
    'position:absolute', 'left:0', 'top:0', 'display:none', 'pointer-events:none',
    'z-index:5', 'max-width:320px', 'padding:5px 10px', 'border-radius:8px',
    'background:rgba(9,13,26,0.88)', 'border:1px solid rgba(140,170,255,0.28)',
    'color:#e8eeff', 'font:500 13px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif',
    'white-space:nowrap', 'overflow:hidden', 'text-overflow:ellipsis',
    'box-shadow:0 6px 20px rgba(0,0,0,0.35)', 'will-change:transform',
  ].join(';');
  return el;
}

// ---- main --------------------------------------------------------------------
export function createScene(container, options = {}) {
  const onSelect = typeof options.onSelect === 'function' ? options.onSelect : () => {};
  const onHover = typeof options.onHover === 'function' ? options.onHover : () => {};

  if (getComputedStyle(container).position === 'static') {
    container.style.position = 'relative';
  }

  const root = document.createElement('div');
  root.style.cssText = [
    'position:absolute', 'inset:0', 'overflow:hidden',
    'background:radial-gradient(ellipse at 50% 42%, #0e162b 0%, #070b17 46%, #03040a 100%)',
    'touch-action:none',
  ].join(';');
  root.tabIndex = 0;
  container.appendChild(root);

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setClearColor(0x000000, 0);
  renderer.shadowMap.enabled = false;
  const canvas = renderer.domElement;
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
  root.appendChild(canvas);

  const tooltip = makeTooltip();
  root.appendChild(tooltip);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1200);
  camera.position.set(0, 46, 70);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.rotateSpeed = 0.62;
  controls.zoomSpeed = 0.85;
  controls.panSpeed = 0.85;
  controls.screenSpacePanning = true;
  controls.minDistance = 2.5;
  controls.maxDistance = 260;
  controls.target.set(0, 0, 0);

  // ---- lights (no shadows) ---------------------------------------------------
  scene.add(new THREE.AmbientLight(0x8c9bc4, 0.95));
  const keyLight = new THREE.DirectionalLight(0xf1f6ff, 1.5);
  keyLight.position.set(4, 6, 8);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0x4a68b0, 0.55);
  rimLight.position.set(-6, -3, -5);
  scene.add(rimLight);

  // ---- shared resources ------------------------------------------------------
  const sharedGeos = [];
  const sharedMats = [];
  const sharedTexs = [];
  function own(geo) { sharedGeos.push(geo); return geo; }
  function ownMat(mat) { sharedMats.push(mat); return mat; }
  function ownTex(tex) { sharedTexs.push(tex); return tex; }

  // soft radial glow used by halos, star glow, flash
  function makeGlowTexture() {
    const size = 128;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.2, 'rgba(255,255,255,0.82)');
    g.addColorStop(0.46, 'rgba(255,255,255,0.34)');
    g.addColorStop(0.74, 'rgba(255,255,255,0.1)');
    g.addColorStop(1.0, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return ownTex(tex);
  }
  const glowTex = makeGlowTexture();

  const bodyGeo = own(new THREE.IcosahedronGeometry(1, 4));   // 500 triangles, smooth
  const moonGeo = own(new THREE.IcosahedronGeometry(1, 1));   // 80 triangles
  const ringGeo = own(new THREE.RingGeometry(1.24, 1.58, 40));

  const sessionMats = {};
  for (const tool of Object.keys(SESSION_COLOR)) {
    sessionMats[tool] = ownMat(new THREE.MeshPhongMaterial({
      color: SESSION_COLOR[tool], specular: 0x2a2f3a, shininess: 18,
    }));
  }
  const sessionFallbackMat = ownMat(new THREE.MeshPhongMaterial({
    color: SESSION_FALLBACK, specular: 0x2a2f3a, shininess: 18,
  }));
  const swarmMat = ownMat(new THREE.MeshPhongMaterial({
    color: SWARM_COLOR, specular: 0x333a4a, shininess: 22,
  }));
  const swarmRingMat = ownMat(new THREE.MeshBasicMaterial({
    color: SWARM_RING_COLOR, transparent: true, opacity: 0.55,
    side: THREE.DoubleSide, depthWrite: false,
  }));

  const noteActiveMats = {};
  const noteDoneMats = {};
  const haloMats = {};
  for (const name of Object.keys(NOTE_HEX)) {
    const hex = NOTE_HEX[name];
    noteActiveMats[name] = ownMat(new THREE.MeshBasicMaterial({ color: hex }));
    noteDoneMats[name] = ownMat(new THREE.MeshBasicMaterial({
      color: new THREE.Color(hex).multiplyScalar(0.34),
    }));
    haloMats[name] = ownMat(new THREE.SpriteMaterial({
      map: glowTex, color: hex, transparent: true, opacity: 1.0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
  }

  const starMat = ownMat(new THREE.MeshBasicMaterial({ color: STAR_COLOR }));
  const starGlowMat = ownMat(new THREE.SpriteMaterial({
    map: glowTex, color: STAR_GLOW_COLOR, transparent: true, opacity: 0.36,
    blending: THREE.AdditiveBlending, depthWrite: false,
  }));

  const moonMats = {
    active: ownMat(new THREE.MeshBasicMaterial({ color: 0xd8ffe8 })),
    starting: ownMat(new THREE.MeshBasicMaterial({ color: 0xffb454 })),
    grey: ownMat(new THREE.MeshBasicMaterial({ color: 0x5f6878 })),
    checkBright: ownMat(new THREE.MeshBasicMaterial({ color: 0xfff0b8 })),
    checkDone: ownMat(new THREE.MeshBasicMaterial({ color: 0x474d61 })),
  };

  // ---- quiet star field (one shared Points object, seeded) -------------------
  {
    const count = 780;
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const rnd = mulberry32(0x51a7f13d);
    for (let i = 0; i < count; i++) {
      const u = rnd() * 2 - 1;
      const phi = rnd() * TAU;
      const s = Math.sqrt(1 - u * u);
      const r = 260 + rnd() * 280;
      pos[i * 3] = s * Math.cos(phi) * r;
      pos[i * 3 + 1] = u * r;
      pos[i * 3 + 2] = s * Math.sin(phi) * r;
      const b = 0.35 + rnd() * 0.55;
      const warm = rnd();
      col[i * 3] = b * (0.82 + warm * 0.18);
      col[i * 3 + 1] = b * (0.86 + warm * 0.06);
      col[i * 3 + 2] = b * (1.0 - warm * 0.12);
    }
    const geo = own(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const mat = ownMat(new THREE.PointsMaterial({
      size: 1.9, sizeAttenuation: true, vertexColors: true,
      transparent: true, opacity: 0.85, depthWrite: false,
    }));
    const stars = new THREE.Points(geo, mat);
    stars.frustumCulled = false;
    scene.add(stars);
  }

  // ---- explosion particle pool (ONE particle system) -------------------------
  const pPos = new Float32Array(MAX_PARTICLES * 3);
  const pCol = new Float32Array(MAX_PARTICLES * 3);
  const pVel = new Float32Array(MAX_PARTICLES * 3);
  const pBase = new Float32Array(MAX_PARTICLES * 3);
  const pLife = new Float32Array(MAX_PARTICLES);
  const pMax = new Float32Array(MAX_PARTICLES);
  let pCount = 0;
  for (let i = 0; i < MAX_PARTICLES; i++) pPos[i * 3 + 1] = -9999;
  const pGeo = own(new THREE.BufferGeometry());
  const pPosAttr = new THREE.BufferAttribute(pPos, 3);
  const pColAttr = new THREE.BufferAttribute(pCol, 3);
  pPosAttr.setUsage(THREE.DynamicDrawUsage);
  pColAttr.setUsage(THREE.DynamicDrawUsage);
  pGeo.setAttribute('position', pPosAttr);
  pGeo.setAttribute('color', pColAttr);
  pGeo.setDrawRange(0, 0);
  const pMat = ownMat(new THREE.PointsMaterial({
    size: 0.8, map: glowTex, sizeAttenuation: true, vertexColors: true,
    transparent: true, opacity: 0.95, depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));
  const particles = new THREE.Points(pGeo, pMat);
  particles.frustumCulled = false;
  particles.visible = false;
  scene.add(particles);

  // flash sprite pool (materials are owned by the pool, disposed in dispose())
  const flashes = [];
  for (let i = 0; i < FLASH_POOL; i++) {
    const mat = new THREE.SpriteMaterial({
      map: glowTex, color: 0xffffff, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.visible = false;
    scene.add(sprite);
    flashes.push({ sprite, mat: mat, age: 0, dur: 0.5, s0: 1, s1: 4, active: false });
  }
  let flashCursor = 0;

  // ---- scene graph roots -----------------------------------------------------
  const universeGroup = new THREE.Group();
  scene.add(universeGroup);
  const systemGroup = new THREE.Group();   // holds star systems
  const freeGroup = new THREE.Group();     // "Ý tưởng" zone at the centre
  universeGroup.add(systemGroup);
  universeGroup.add(freeGroup);

  const FREE_KEY = '\u0000free';
  const sysRecords = new Map();   // id -> { id, name, group, label, labelTex, labelMat, labelY }
  const records = new Map();      // planet id -> record
  const planetList = [];          // records currently alive (not exploding)

  let hasData = false;
  let lastSysSig = null;
  let lastLayoutSig = null;
  let systemsOrder = [];
  let selectedId = null;
  let hoveredRec = null;
  let focusedId = null;
  let followLast = new THREE.Vector3();
  let followActive = false;
  let freeLabelSprite = null;
  let freeLabelTex = null;
  let freeLabelMat = null;
  let freeLabelY = -1;
  let fitCircles = [];
  let labelMaxF = 2.0;
  let atOverview = true;

  // overview camera + smooth tween state
  const overviewPos = new THREE.Vector3(0, 46, 70);
  const overviewTarget = new THREE.Vector3(0, 0, 0);
  let camTween = null;

  // reduced motion
  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  let reducedMotion = !!(mq && mq.matches);
  function onMotionChange(e) { reducedMotion = !!e.matches; }
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', onMotionChange);
    else if (mq.addListener) mq.addListener(onMotionChange);
  }

  let paused = false;
  let disposed = false;
  let rafId = 0;
  let lastTime = 0;
  let animTime = 0;

  // scratch objects (no allocations in the frame loop)
  const tmpV = new THREE.Vector3();
  const tmpV2 = new THREE.Vector3();
  const tmpV3 = new THREE.Vector3();
  const ndcVec = new THREE.Vector2();
  const raycaster = new THREE.Raycaster();

  // ---- label sprites (face the camera automatically) -------------------------
  const LABEL_W = 7.0;
  const LABEL_H = 1.75;
  function makeLabel(text, colorCss, fontSize) {
    const W = 512, H = 128;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '700 ' + (fontSize || 68) + 'px system-ui,-apple-system,"Segoe UI",sans-serif';
    ctx.shadowColor = colorCss;
    ctx.shadowBlur = 18;
    ctx.fillStyle = colorCss;
    ctx.fillText(text, W / 2, H / 2 + 3, W - 40);
    ctx.shadowBlur = 0;
    ctx.fillText(text, W / 2, H / 2 + 3, W - 40);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    const mat = new THREE.SpriteMaterial({
      map: tex, transparent: true, depthTest: false, depthWrite: false, opacity: 0.95,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(LABEL_W, LABEL_H, 1);
    sprite.renderOrder = 30;
    return { sprite: sprite, tex: tex, mat: mat };
  }
  function disposeLabel(lbl) {
    if (!lbl) return;
    if (lbl.sprite && lbl.sprite.parent) lbl.sprite.parent.remove(lbl.sprite);
    if (lbl.mat) lbl.mat.dispose();
    if (lbl.tex) lbl.tex.dispose();
  }

  function ensureSystemRecord(sys) {
    let rec = sysRecords.get(sys.id);
    const displayName = (sys.name != null && String(sys.name).length) ? String(sys.name) : String(sys.id);
    if (!rec) {
      const group = new THREE.Group();
      const star = new THREE.Mesh(bodyGeo, starMat);
      star.scale.setScalar(0.8);
      group.add(star);
      const glow = new THREE.Sprite(starGlowMat);
      glow.scale.set(5.4, 5.4, 1);
      group.add(glow);
      const label = makeLabel(displayName, '#e6edff', 68);
      label.sprite.position.set(0, 3.3, 0);
      group.add(label.sprite);
      systemGroup.add(group);
      rec = {
        id: sys.id, name: displayName, group: group,
        label: label.sprite, labelTex: label.tex, labelMat: label.mat, labelY: 2.95,
        labelScale: 1,
      };
      sysRecords.set(sys.id, rec);
    } else if (rec.name !== displayName) {
      disposeLabel({ sprite: rec.label, mat: rec.labelMat, tex: rec.labelTex });
      const label = makeLabel(displayName, '#e6edff', 68);
      label.sprite.position.set(0, rec.labelY, 0);
      rec.group.add(label.sprite);
      rec.name = displayName;
      rec.label = label.sprite;
      rec.labelTex = label.tex;
      rec.labelMat = label.mat;
    }
    return rec;
  }

  function ensureFreeLabel() {
    if (!freeLabelSprite) {
      const label = makeLabel('Ý tưởng', '#a9bcff', 68);
      freeGroup.add(label.sprite);
      freeLabelSprite = label.sprite;
      freeLabelTex = label.tex;
      freeLabelMat = label.mat;
    }
  }

  // ---- planet visuals ---------------------------------------------------------
  function visualFor(p) {
    if (p.kind === 'note') {
      const colorName = NOTE_HEX[p.color] !== undefined ? p.color : 'gold';
      const done = !!p.done;
      return {
        radius: done ? NOTE_DONE_RADIUS : NOTE_RADIUS,
        material: done ? noteDoneMats[colorName] : noteActiveMats[colorName],
        haloMat: done ? null : haloMats[colorName],
        pulse: !done,
        ring: false,
        glowHex: NOTE_HEX[colorName],
        moonSize: 0.085,
      };
    }
    if (p.kind === 'swarm') {
      return {
        radius: SWARM_RADIUS,
        material: swarmMat,
        haloMat: null,
        pulse: false,
        ring: true,
        glowHex: SWARM_COLOR,
        moonSize: 0.115,
      };
    }
    const tool = SESSION_COLOR[p.tool] !== undefined ? p.tool : null;
    return {
      radius: sessionRadius(p),
      material: tool ? sessionMats[tool] : sessionFallbackMat,
      haloMat: null,
      pulse: false,
      ring: false,
      glowHex: tool ? SESSION_COLOR[tool] : SESSION_FALLBACK,
      moonSize: 0.1,
    };
  }

  function moonsSig(p) {
    const m = p.moons;
    if (!Array.isArray(m) || m.length === 0) return '';
    const n = Math.min(m.length, MAX_MOONS);
    let s = String(m.length) + ':';
    for (let i = 0; i < n; i++) {
      const mm = m[i] || {};
      if (p.kind === 'note') s += (mm.done ? '1' : '0');
      else if (p.kind === 'swarm') s += String(mm.state || '');
      else s += 'x';
      s += ',';
    }
    return s;
  }

  function planetSig(p) {
    let s = p.kind + '\u0001' + (p.title == null ? '' : p.title) + '\u0001'
      + (p.system == null ? '' : p.system) + '\u0001' + (p.done ? '1' : '0');
    if (p.kind === 'session') {
      s += '\u0001' + (p.tool == null ? '' : p.tool) + '\u0001'
        + (isFiniteNumber(p.share) ? p.share.toPrecision(6) : 'n');
    } else if (p.kind === 'note') {
      s += '\u0001' + (p.color == null ? '' : p.color);
    } else if (p.kind === 'swarm') {
      s += '\u0001' + (p.level == null ? '' : p.level);
    }
    return s + '\u0001' + moonsSig(p);
  }

  function buildMoons(rec, p) {
    // clear old moons (shared geo/mats: nothing per-moon to dispose)
    while (rec.moonsGroup.children.length) {
      rec.moonsGroup.remove(rec.moonsGroup.children[0]);
    }
    rec.moons.length = 0;
    const list = Array.isArray(p.moons) ? p.moons : [];
    const n = Math.min(list.length, MAX_MOONS);
    for (let i = 0; i < n; i++) {
      const m = list[i] || {};
      let mat;
      if (p.kind === 'note') mat = m.done ? moonMats.checkDone : moonMats.checkBright;
      else if (p.kind === 'swarm') {
        if (m.state === 'active') mat = moonMats.active;
        else if (m.state === 'starting') mat = moonMats.starting;
        else mat = moonMats.grey;
      } else mat = moonMats.grey;
      const layer = i % 3;
      const dist = rec.radius + 0.5 + layer * 0.25 + hash01(rec.id + ':m' + i, 'd') * 0.06;
      const pivot = new THREE.Group();
      pivot.rotation.x = (layer - 1) * 0.36 + (hash01(rec.id + ':m' + i, 'x') - 0.5) * 0.2;
      pivot.rotation.z = (hash01(rec.id + ':m' + i, 'z') - 0.5) * 0.25;
      const mesh = new THREE.Mesh(moonGeo, mat);
      mesh.position.x = dist;
      const mr = rec.moonSize * (0.85 + hash01(rec.id + ':m' + i, 'r') * 0.35);
      mesh.scale.setScalar(mr);
      pivot.add(mesh);
      const phase = hash01(rec.id + ':m' + i, 'p') * TAU;
      pivot.rotation.y = phase;
      rec.moonsGroup.add(pivot);
      rec.moons.push({
        pivot: pivot,
        phase: phase,
        speed: (0.5 + hash01(rec.id + ':m' + i, 's') * 0.55) * (i % 2 ? -1 : 1),
      });
    }
  }

  function applyVisual(rec, p, rebuildMoons) {
    const vis = visualFor(p);
    rec.radius = vis.radius;
    rec.moonSize = vis.moonSize;
    rec.pulse = vis.pulse;
    rec.glowHex = vis.glowHex;
    rec.body.material = vis.material;
    if (vis.haloMat) {
      if (!rec.halo) {
        rec.halo = new THREE.Sprite(vis.haloMat);
        rec.halo.renderOrder = 4;
        rec.root.add(rec.halo);
      } else {
        rec.halo.material = vis.haloMat;
      }
      rec.halo.visible = true;
      rec.halo.scale.set(rec.radius * 8.2, rec.radius * 8.2, 1);
    } else if (rec.halo) {
      rec.halo.visible = false;
    }
    if (vis.ring) {
      if (!rec.ring) {
        rec.ring = new THREE.Mesh(ringGeo, swarmRingMat);
        rec.ring.rotation.set(-Math.PI / 2 + 0.26, 0.12, 0.18);
        rec.ring.renderOrder = 3;
        rec.root.add(rec.ring);
      }
      rec.ring.visible = true;
      rec.ring.scale.setScalar(rec.radius);
    } else if (rec.ring) {
      rec.ring.visible = false;
    }
    rec.body.scale.setScalar(rec.radius);
    rec.msig = moonsSig(p);
    if (rebuildMoons) buildMoons(rec, p);
  }

  function createPlanet(p, orbitKey) {
    const id = String(p.id);
    const vis = visualFor(p);
    const pivot = new THREE.Group();
    pivot.rotation.x = (hash01(id, 'tx') - 0.5) * 0.3;
    pivot.rotation.z = (hash01(id, 'tz') - 0.5) * 0.3;
    const rootGroup = new THREE.Group();
    pivot.add(rootGroup);
    const body = new THREE.Mesh(bodyGeo, vis.material);
    rootGroup.add(body);
    const moonsGroup = new THREE.Group();
    rootGroup.add(moonsGroup);
    const parent = orbitKey === FREE_KEY ? freeGroup : sysRecords.get(orbitKey).group;
    parent.add(pivot);
    const rec = {
      id: id, kind: p.kind, data: p, sig: planetSig(p), msig: moonsSig(p),
      pivot: pivot, root: rootGroup, body: body, ring: null, halo: null,
      moonsGroup: moonsGroup, moons: [],
      angle: hash01(id, 'anchor') * TAU,
      angleInit: hash01(id, 'anchor') * TAU,
      speed: (p.kind === 'note' ? 0.03 : 0.045) + hash01(id, 'speed') * 0.045,
      orbitR: 1.7, orbitKey: orbitKey,
      radius: vis.radius, moonSize: vis.moonSize, pulse: vis.pulse, glowHex: vis.glowHex,
      pulsePhase: hash01(id, 'pulse') * TAU,
      hoverScale: 1, exploding: false,
      initialised: false,
    };
    applyVisual(rec, p, true);
    records.set(id, rec);
    planetList.push(rec);
    return rec;
  }

  function updatePlanet(rec, p) {
    rec.kind = p.kind;
    rec.data = p;
    rec.sig = planetSig(p);
    const rebuild = rec.msig !== moonsSig(p);
    applyVisual(rec, p, rebuild);
  }

  // detach a record and free anything it owns (all planet geometry/materials are
  // shared; if a per-planet owned resource is ever added, release it here)
  function releaseRoot(rec) {
    if (rec.pivot.parent) rec.pivot.parent.remove(rec.pivot);
    rec.pivot.traverse(function (obj) {
      if (obj.userData && obj.userData.owned) {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          if (obj.material.map && obj.material.map.userData.owned) obj.material.map.dispose();
          obj.material.dispose();
        }
      }
    });
  }

  function removePlanetRecord(rec) {
    const idx = planetList.indexOf(rec);
    if (idx !== -1) {
      planetList[idx] = planetList[planetList.length - 1];
      planetList.pop();
    }
    releaseRoot(rec);
    records.delete(rec.id);
    if (selectedId === rec.id) {
      selectedId = null;
      onSelect(null);
    }
    if (hoveredRec === rec) setHover(null);
    if (focusedId === rec.id) {
      focusedId = null;
      followActive = false;
    }
  }

  function setHover(rec) {
    if (hoveredRec === rec) return;
    hoveredRec = rec;
    if (rec) {
      tooltip.textContent = rec.data && rec.data.title != null ? String(rec.data.title) : '';
      tooltip.style.display = 'block';
      canvas.style.cursor = 'pointer';
    } else {
      tooltip.style.display = 'none';
      canvas.style.cursor = '';
    }
    onHover(rec ? rec.data : null);
  }

  // ---- layout / orbit indexing -------------------------------------------------
  let orbitStep = ORBIT_STEP_MAX;
  let freeLabelScale = 1;
  let lastW = 0, lastH = 0;

  function orbitKeyOf(p, sysIds) {
    if (p.kind !== 'note' && p.kind !== 'session' && p.kind !== 'swarm') return FREE_KEY;
    if (p.system != null && sysIds.has(p.system)) return p.system;
    return FREE_KEY;
  }

  function placeRecord(rec) {
    const a = rec.angle;
    rec.root.position.set(Math.cos(a) * rec.orbitR, 0, Math.sin(a) * rec.orbitR);
  }

  function reindexOrbits() {
    const groups = new Map();
    for (let i = 0; i < planetList.length; i++) {
      const rec = planetList[i];
      let arr = groups.get(rec.orbitKey);
      if (!arr) { arr = []; groups.set(rec.orbitKey, arr); }
      arr.push(rec);
    }
    groups.forEach(function (arr, key) {
      arr.sort(function (a, b) { return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0); });
      const isFree = key === FREE_KEY;
      const base = isFree ? FREE_ORBIT_BASE : ORBIT_BASE;
      const step = isFree ? FREE_ORBIT_STEP : orbitStep;
      for (let i = 0; i < arr.length; i++) {
        const rec = arr[i];
        rec.orbitR = base + i * step + hash01(rec.id, isFree ? 'fr' : 'sr') * 0.14;
        rec.initialised = true;
        placeRecord(rec);
      }
    });
  }

  function updateFreeLabel(freeCount) {
    if (freeCount > 0) {
      ensureFreeLabel();
      freeLabelSprite.visible = true;
      if (freeLabelSprite.position.y !== freeLabelY) {
        freeLabelSprite.position.set(0, freeLabelY, 0);
        freeLabelScale = 0;
      }
    } else if (freeLabelSprite) {
      freeLabelSprite.visible = false;
    }
  }

  // Fit the overview camera so systems + labels fill VIEW_FILL of the width or
  // height (whichever binds first), centred, for any aspect ratio and count.
  function applyOverviewFit() {
    const aspect = Math.max(0.2, camera.aspect || 1.6);
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const sinE = CAM_SIN_E, cosE = CAM_COS_E;
    const circles = fitCircles;
    let xMin = 0, xMax = 0, zMin = 0, zMax = 0, any = false;
    for (let i = 0; i < circles.length; i++) {
      const c = circles[i];
      if (!any) {
        xMin = c.x - c.r; xMax = c.x + c.r; zMin = c.z - c.r; zMax = c.z + c.r; any = true;
      } else {
        if (c.x - c.r < xMin) xMin = c.x - c.r;
        if (c.x + c.r > xMax) xMax = c.x + c.r;
        if (c.z - c.r < zMin) zMin = c.z - c.r;
        if (c.z + c.r > zMax) zMax = c.z + c.r;
      }
    }
    const cx = any ? (xMin + xMax) / 2 : 0;
    const cz = any ? (zMin + zMax) / 2 : 0;
    const kx = VIEW_FILL * tanHalf * aspect;
    const ky = VIEW_FILL * tanHalf;
    let D = 40, s = 0, A = 0, B = 0, Dx = 0;
    for (let iter = 0; iter < 8; iter++) {
      A = -Infinity; B = -Infinity; Dx = 1;
      for (let i = 0; i < circles.length; i++) {
        const c = circles[i];
        const relCx = c.x - cx, relCz = c.z - cz;
        // footprint of the whole orbital disc
        for (let k = 0; k < 24; k++) {
          const ang = k * TAU / 24;
          const rx = Math.cos(ang) * c.r, rz = Math.sin(ang) * c.r;
          const u = relCx + rx;
          const v = -(relCz + rz) * sinE;
          const dep = (relCz + rz) * cosE;
          const ax = dep + Math.abs(u) / kx;
          if (ax > Dx) Dx = ax;
          const av = dep + v / ky;
          if (av > A) A = av;
          const bv = dep - v / ky;
          if (bv > B) B = bv;
        }
        if (c.labelY != null) {
          const depC = c.labelY * sinE + relCz * cosE;
          const vC = c.labelY * cosE - relCz * sinE;
          const dC = Math.max(1, D - depC);
          const f = clamp(dC * aspect * LABEL_SCALE_PER_ASPECT_DIST, LABEL_MIN_SCALE, labelMaxF);
          const halfW = LABEL_W * f * 0.5, halfH = LABEL_H * f * 0.5;
          const ax = depC + (Math.abs(relCx) + halfW) / kx;
          if (ax > Dx) Dx = ax;
          const av = depC + (vC + halfH) / ky;
          if (av > A) A = av;
          const bv = depC + (-vC + halfH) / ky;
          if (bv > B) B = bv;
        }
      }
      const newD = Math.max(Dx, (A + B) / 2, 3);
      s = (A - B) * ky / 2;
      if (Math.abs(newD - D) < 0.005) { D = newD; break; }
      D = newD;
    }
    overviewTarget.set(cx, cosE * s, cz - sinE * s);
    overviewPos.set(cx, cosE * s + sinE * D, cz - sinE * s + cosE * D);
    controls.maxDistance = Math.max(90, D * 2.5 + 20);
    const far = Math.max(1200, D * 3 + 700);
    if (Math.abs(far - camera.far) > 1) {
      camera.far = far;
      camera.updateProjectionMatrix();
    }
  }

  function computeLayout(systemsIn, planetsIn, sysIds) {
    const counts = new Map();
    let freeCount = 0;
    for (let i = 0; i < planetsIn.length; i++) {
      const p = planetsIn[i];
      if (!p) continue;
      const key = orbitKeyOf(p, sysIds);
      if (key === FREE_KEY) freeCount++;
      else counts.set(key, (counts.get(key) || 0) + 1);
    }
    let maxCount = 0;
    counts.forEach(function (v) { if (v > maxCount) maxCount = v; });
    orbitStep = maxCount > 1 ? Math.min(ORBIT_STEP_MAX, ORBIT_SPAN / (maxCount - 1)) : ORBIT_STEP_MAX;
    const maxOrbit = ORBIT_BASE + (maxCount > 1 ? orbitStep * (maxCount - 1) : 0) + 0.35;
    const spacing = 2 * maxOrbit + SYSTEM_MARGIN;
    const freeOrbitMax = freeCount > 0 ? FREE_ORBIT_BASE + (freeCount - 1) * FREE_ORBIT_STEP + 0.2 : 0;
    const freeR = freeCount > 0 ? freeOrbitMax + 0.66 : 0;
    freeLabelY = freeCount > 0 ? freeR + 2.4 : 0;

    const n = systemsIn.length;
    const positions = new Map();
    if (n === 1) {
      const x = freeCount > 0 ? spacing * 0.62 : 0;
      positions.set(systemsIn[0].id, { x: x, z: 0 });
    } else if (n > 1) {
      const layoutRadius = spacing / (2 * Math.sin(Math.PI / n));
      for (let i = 0; i < n; i++) {
        const id = systemsIn[i].id;
        const baseAng = -Math.PI / 2 + i * TAU / n;
        const ang = baseAng + (hash01(String(id), 'la') - 0.5) * (TAU / n) * 0.26;
        const rad = layoutRadius + (hash01(String(id), 'lr') - 0.5) * spacing * 0.12;
        positions.set(id, { x: Math.cos(ang) * rad, z: Math.sin(ang) * rad });
      }
    }
    // label above the outermost orbit + planet + padding
    labelMaxF = Math.max(0.28, spacing * 0.66 / LABEL_W);
    const labelYs = new Map();
    fitCircles = [];
    for (let i = 0; i < systemsIn.length; i++) {
      const id = systemsIn[i].id;
      const cnt = counts.get(id) || 0;
      const rOrbitMax = cnt > 0 ? ORBIT_BASE + (cnt - 1) * orbitStep + 0.14 : 0;
      const rSys = cnt > 0 ? rOrbitMax + 0.72 : 1.35;
      const ly = rSys + 2.4;
      labelYs.set(id, ly);
      const pos = positions.get(id) || { x: 0, z: 0 };
      fitCircles.push({ x: pos.x, z: pos.z, r: rSys, labelY: ly });
    }
    if (freeCount > 0) fitCircles.push({ x: 0, z: 0, r: freeR, labelY: freeLabelY });
    applyOverviewFit();
    return {
      positions: positions,
      labelYs: labelYs,
      maxCount: maxCount,
      freeCount: freeCount,
      freeR: freeR,
      sig: systemsIn.map(function (s) { return s.id; }).join('\u0002') + '|' + maxCount + '|' + freeCount,
    };
  }

  // ---- setData -----------------------------------------------------------------
  function setData(data) {
    if (disposed) return;
    const systemsIn = Array.isArray(data && data.systems) ? data.systems.filter(function (s) { return s && s.id != null; }) : [];
    const planetsIn = Array.isArray(data && data.planets) ? data.planets.filter(function (p) { return p && p.id != null; }) : [];
    const firstLoad = !hasData;

    const sysIds = new Set();
    for (let i = 0; i < systemsIn.length; i++) sysIds.add(systemsIn[i].id);
    const incoming = new Map();
    for (let i = 0; i < planetsIn.length; i++) incoming.set(String(planetsIn[i].id), planetsIn[i]);

    const sysSig = systemsIn.map(function (s) { return s.id + '\u0001' + (s.name == null ? '' : s.name); }).join('\u0002');

    // 1. remove planets that disappeared, changed kind or moved zone
    const current = planetList.slice();
    for (let i = 0; i < current.length; i++) {
      const rec = current[i];
      const p = incoming.get(rec.id);
      if (!p || p.kind !== rec.kind || orbitKeyOf(p, sysIds) !== rec.orbitKey) {
        removePlanetRecord(rec);
      }
    }

    // 2. systems: remove obsolete, add new, rename changed
    sysRecords.forEach(function (rec, id) {
      if (!sysIds.has(id)) {
        systemGroup.remove(rec.group);
        disposeLabel({ sprite: rec.label, mat: rec.labelMat, tex: rec.labelTex });
        sysRecords.delete(id);
      }
    });
    for (let i = 0; i < systemsIn.length; i++) ensureSystemRecord(systemsIn[i]);
    systemsOrder = systemsIn.map(function (s) { return s.id; });

    // 3. layout (stars and orbits)
    const layout = computeLayout(systemsIn, planetsIn, sysIds);
    if (layout.sig !== lastLayoutSig) {
      layout.positions.forEach(function (pos, id) {
        const sr = sysRecords.get(id);
        if (sr) sr.group.position.set(pos.x, 0, pos.z);
      });
      lastLayoutSig = layout.sig;
    }
    layout.labelYs.forEach(function (ly, id) {
      const sr = sysRecords.get(id);
      if (sr && sr.labelY !== ly) {
        sr.labelY = ly;
        sr.label.position.set(0, ly, 0);
        sr.labelScale = 0;
      }
    });
    updateFreeLabel(layout.freeCount);

    // 4. add or update planets (existing orbit angles are kept)
    for (let i = 0; i < planetsIn.length; i++) {
      const p = planetsIn[i];
      const id = String(p.id);
      const existing = records.get(id);
      if (existing) {
        if (existing.exploding) continue;
        const sig = planetSig(p);
        if (sig === existing.sig) {
          existing.data = p;
        } else {
          updatePlanet(existing, p);
        }
      } else {
        createPlanet(p, orbitKeyOf(p, sysIds));
      }
    }

    // 5. orbit radii for the current membership (angles untouched)
    reindexOrbits();

    // 6. drop references to removed planets
    if (selectedId != null && !records.has(selectedId)) {
      selectedId = null;
      onSelect(null);
    }
    if (hoveredRec && !records.has(hoveredRec.id)) setHover(null);

    lastSysSig = sysSig;
    if (firstLoad) {
      hasData = true;
      camera.position.copy(overviewPos);
      controls.target.copy(overviewTarget);
      atOverview = true;
      controls.update();
      lastTime = 0;
      renderNow();
    }
  }

  // ---- camera focus --------------------------------------------------------------
  const focusOffsetVec = new THREE.Vector3();
  function computeFocus(rec, outOffset) {
    // target world position -> tmpV, camera offset -> outOffset
    rec.root.getWorldPosition(tmpV);
    let cx = 0, cz = 0;
    if (rec.orbitKey !== FREE_KEY) {
      const sr = sysRecords.get(rec.orbitKey);
      if (sr) { cx = sr.group.position.x; cz = sr.group.position.z; }
    }
    outOffset.set(tmpV.x - cx, 0, tmpV.z - cz);
    if (outOffset.lengthSq() < 0.01) outOffset.set(0.35, 0, 1);
    outOffset.normalize();
    outOffset.y = 0.48;
    outOffset.normalize();
    const dist = clamp(rec.radius * 12 + 3.4, 4.8, 13);
    outOffset.multiplyScalar(dist);
  }

  function jumpTo(rec) {
    camTween = null;
    if (rec) {
      computeFocus(rec, focusOffsetVec);
      controls.target.copy(tmpV);
      camera.position.copy(tmpV).add(focusOffsetVec);
      focusedId = rec.id;
      followActive = true;
      followLast.copy(tmpV);
      atOverview = false;
    } else {
      controls.target.copy(overviewTarget);
      camera.position.copy(overviewPos);
      focusedId = null;
      followActive = false;
      atOverview = true;
    }
    controls.update();
  }

  function focus(id) {
    if (disposed) return;
    const pid = id == null ? null : String(id);
    let rec = null;
    if (pid != null) {
      rec = records.get(pid) || null;
      if (!rec || rec.exploding) return;
    }
    if (reducedMotion) {
      jumpTo(rec);
      return;
    }
    atOverview = false;
    const tw = {
      id: rec ? rec.id : null,
      t: 0,
      dur: FOCUS_DURATION,
      fromPos: camera.position.clone(),
      fromTarget: controls.target.clone(),
      offset: new THREE.Vector3(),
    };
    if (rec) computeFocus(rec, tw.offset);
    camTween = tw;
    followActive = false;
  }

  // ---- explosions ------------------------------------------------------------------
  const explosions = [];
  const tmpColor = new THREE.Color();

  function spawnFlash(x, y, z, hex, radius, soft) {
    const f = flashes[flashCursor];
    flashCursor = (flashCursor + 1) % FLASH_POOL;
    f.active = true;
    f.age = 0;
    f.dur = soft ? REDUCED_EXPLODE_DURATION : 0.6;
    f.s0 = radius * 2.4;
    f.s1 = radius * (soft ? 4.8 : 9.0);
    f.sprite.position.set(x, y, z);
    f.mat.color.setHex(hex);
    f.mat.opacity = soft ? 0.55 : 1.0;
    f.sprite.scale.set(f.s0, f.s0, 1);
    f.sprite.visible = true;
    f.soft = !!soft;
  }

  function spawnParticles(x, y, z, hex) {
    tmpColor.setHex(hex);
    const br = tmpColor.r, bg = tmpColor.g, bb = tmpColor.b;
    const n = Math.min(EXPLODE_PARTICLES, MAX_PARTICLES - pCount);
    for (let k = 0; k < n; k++) {
      const i = pCount++;
      const theta = Math.random() * TAU;
      const u = Math.random() * 2 - 1;
      const s = Math.sqrt(1 - u * u);
      const dx = s * Math.cos(theta), dy = u, dz = s * Math.sin(theta);
      const rr = 0.15 + Math.random() * 0.35;
      const k3 = i * 3;
      pPos[k3] = x + dx * rr;
      pPos[k3 + 1] = y + dy * rr;
      pPos[k3 + 2] = z + dz * rr;
      const speed = 1.8 + Math.random() * 4.2;
      pVel[k3] = dx * speed;
      pVel[k3 + 1] = dy * speed + 0.5;
      pVel[k3 + 2] = dz * speed;
      const w = 0.12 + Math.random() * 0.55;
      pBase[k3] = br + (1 - br) * w;
      pBase[k3 + 1] = bg + (1 - bg) * w;
      pBase[k3 + 2] = bb + (1 - bb) * w;
      pCol[k3] = pBase[k3];
      pCol[k3 + 1] = pBase[k3 + 1];
      pCol[k3 + 2] = pBase[k3 + 2];
      const life = 0.42 + Math.random() * 0.38;
      pLife[i] = life;
      pMax[i] = life;
    }
    if (n > 0) {
      pGeo.setDrawRange(0, pCount);
      pPosAttr.needsUpdate = true;
      pColAttr.needsUpdate = true;
      particles.visible = true;
    }
  }

  function finishExplosion(e) {
    const rec = e.rec;
    records.delete(rec.id);
    if (selectedId === rec.id) {
      selectedId = null;
      onSelect(null);
    }
    if (hoveredRec === rec) setHover(null);
    if (focusedId === rec.id) { focusedId = null; followActive = false; }
    e.resolve();
  }

  function explode(id) {
    if (disposed) return Promise.resolve();
    const rec = records.get(String(id));
    if (!rec) return Promise.resolve();
    if (rec.exploding) return rec.explodePromise;

    rec.exploding = true;
    const idx = planetList.indexOf(rec);
    if (idx !== -1) {
      planetList[idx] = planetList[planetList.length - 1];
      planetList.pop();
    }
    if (hoveredRec === rec) setHover(null);
    if (focusedId === rec.id) { focusedId = null; followActive = false; }
    if (camTween && camTween.id === rec.id) camTween = null;

    rec.root.getWorldPosition(tmpV);
    const x = tmpV.x, y = tmpV.y, z = tmpV.z;
    const hex = rec.glowHex;
    const radius = rec.radius;

    let resolveFn;
    const promise = new Promise(function (resolve) { resolveFn = resolve; });
    rec.explodePromise = promise;

    releaseRoot(rec);
    spawnFlash(x, y, z, hex, radius, reducedMotion);
    if (!reducedMotion) spawnParticles(x, y, z, hex);
    explosions.push({
      rec: rec, t: 0,
      dur: reducedMotion ? REDUCED_EXPLODE_DURATION : EXPLODE_DURATION,
      resolve: resolveFn,
    });
    schedule();
    return promise;
  }

  // ---- frame update ----------------------------------------------------------------

  function update(dt) {
    if (!reducedMotion) animTime += dt;

    // planets: orbit, hover scale, halo pulse, moons
    for (let i = 0; i < planetList.length; i++) {
      const rec = planetList[i];
      if (!reducedMotion) {
        rec.angle += rec.speed * dt;
        if (rec.angle > TAU) rec.angle -= TAU;
      }
      placeRecord(rec);

      const targetScale = rec === hoveredRec ? 1.18 : 1;
      if (rec.hoverScale !== targetScale) {
        const k = Math.min(1, dt * 12);
        rec.hoverScale += (targetScale - rec.hoverScale) * k;
        if (Math.abs(targetScale - rec.hoverScale) < 0.002) rec.hoverScale = targetScale;
      }
      const rs = rec.radius * rec.hoverScale;
      rec.body.scale.setScalar(rs);
      if (rec.ring && rec.ring.visible) rec.ring.scale.setScalar(rs);
      if (rec.halo && rec.halo.visible) {
        let hs = rec.radius * 8.2 * (0.5 + 0.5 * rec.hoverScale);
        if (rec.pulse && !reducedMotion) hs *= 1 + 0.16 * Math.sin(animTime * 1.9 + rec.pulsePhase);
        rec.halo.scale.set(hs, hs, 1);
      }
      if (!reducedMotion) {
        const ms = rec.moons;
        for (let j = 0; j < ms.length; j++) {
          const m = ms[j];
          m.pivot.rotation.y = m.phase + animTime * m.speed;
        }
      }
    }

    // camera tween / follow
    if (camTween) {
      const tw = camTween;
      tw.t += dt / tw.dur;
      let e = tw.t >= 1 ? 1 : tw.t;
      if (e < 0) e = 0;
      const ease = e * e * (3 - 2 * e);
      let targetRec = null;
      if (tw.id != null) {
        targetRec = records.get(tw.id);
        if (targetRec && targetRec.exploding) targetRec = null;
      }
      if (targetRec) {
        targetRec.root.getWorldPosition(tmpV);
        tmpV2.copy(tmpV).add(tw.offset);
      } else {
        tw.id = null;
        tmpV.copy(overviewTarget);
        tmpV2.copy(overviewPos);
      }
      camera.position.lerpVectors(tw.fromPos, tmpV2, ease);
      controls.target.lerpVectors(tw.fromTarget, tmpV, ease);
      if (tw.t >= 1) {
        camTween = null;
        if (targetRec) {
          focusedId = targetRec.id;
          followActive = true;
          followLast.copy(tmpV);
          atOverview = false;
        } else {
          focusedId = null;
          followActive = false;
          atOverview = true;
        }
      }
    } else if (followActive && focusedId != null) {
      const rec = records.get(focusedId);
      if (rec && !rec.exploding) {
        rec.root.getWorldPosition(tmpV);
        tmpV2.copy(tmpV).sub(followLast);
        camera.position.add(tmpV2);
        controls.target.copy(tmpV);
        followLast.copy(tmpV);
      } else {
        followActive = false;
      }
    }

    // explosion timers
    for (let i = explosions.length - 1; i >= 0; i--) {
      const e = explosions[i];
      e.t += dt;
      if (e.t >= e.dur) {
        explosions[i] = explosions[explosions.length - 1];
        explosions.pop();
        finishExplosion(e);
      }
    }

    // flashes
    for (let i = 0; i < flashes.length; i++) {
      const f = flashes[i];
      if (!f.active) continue;
      f.age += dt;
      const tt = f.age / f.dur;
      if (tt >= 1) {
        f.active = false;
        f.sprite.visible = false;
      } else {
        const sc = f.s0 + (f.s1 - f.s0) * tt;
        f.sprite.scale.set(sc, sc, 1);
        const inv = 1 - tt;
        f.mat.opacity = (f.soft ? 0.55 : 1.0) * inv * inv;
      }
    }

    // particles (compact array, swap-remove dead slots)
    if (pCount > 0) {
      let i = 0;
      while (i < pCount) {
        const life = pLife[i] - dt;
        if (life <= 0) {
          pCount--;
          if (i !== pCount) {
            const a = i * 3, b = pCount * 3;
            pPos[a] = pPos[b]; pPos[a + 1] = pPos[b + 1]; pPos[a + 2] = pPos[b + 2];
            pVel[a] = pVel[b]; pVel[a + 1] = pVel[b + 1]; pVel[a + 2] = pVel[b + 2];
            pBase[a] = pBase[b]; pBase[a + 1] = pBase[b + 1]; pBase[a + 2] = pBase[b + 2];
            pCol[a] = pCol[b]; pCol[a + 1] = pCol[b + 1]; pCol[a + 2] = pCol[b + 2];
            pLife[i] = pLife[pCount];
            pMax[i] = pMax[pCount];
          }
          continue;
        }
        pLife[i] = life;
        const k = i * 3;
        pVel[k] *= 0.985;
        pVel[k + 1] = pVel[k + 1] * 0.985 + 0.3 * dt;
        pVel[k + 2] *= 0.985;
        pPos[k] += pVel[k] * dt;
        pPos[k + 1] += pVel[k + 1] * dt;
        pPos[k + 2] += pVel[k + 2] * dt;
        const fade = life / pMax[i];
        const ff = fade * fade;
        pCol[k] = pBase[k] * ff;
        pCol[k + 1] = pBase[k + 1] * ff;
        pCol[k + 2] = pBase[k + 2] * ff;
        i++;
      }
      pGeo.setDrawRange(0, pCount);
      pPosAttr.needsUpdate = true;
      pColAttr.needsUpdate = true;
      if (pCount === 0) {
        particles.visible = false;
        for (let j = 0; j < MAX_PARTICLES; j++) pPos[j * 3 + 1] = -9999;
      }
    }

    // distance-aware label size (readable in overview, not huge up close)
    for (let i = 0; i < systemsOrder.length; i++) {
      const sr = sysRecords.get(systemsOrder[i]);
      if (!sr) continue;
      const gx = sr.group.position.x, gz = sr.group.position.z;
      const dx = camera.position.x - gx;
      const dy = camera.position.y - sr.labelY;
      const dz = camera.position.z - gz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const f = clamp(d * camera.aspect * LABEL_SCALE_PER_ASPECT_DIST, LABEL_MIN_SCALE, labelMaxF);
      if (Math.abs(f - sr.labelScale) > 0.015) {
        sr.labelScale = f;
        sr.label.scale.set(LABEL_W * f, LABEL_H * f, 1);
      }
    }
    if (freeLabelSprite && freeLabelSprite.visible) {
      const dx = camera.position.x, dy = camera.position.y - freeLabelY, dz = camera.position.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const f = clamp(d * camera.aspect * LABEL_SCALE_PER_ASPECT_DIST, LABEL_MIN_SCALE, labelMaxF);
      if (Math.abs(f - freeLabelScale) > 0.015) {
        freeLabelScale = f;
        freeLabelSprite.scale.set(LABEL_W * f, LABEL_H * f, 1);
      }
    }
  }

  // ---- render loop (fully stopped when paused or document.hidden) -------------------
  function frame(now) {
    rafId = 0;
    if (disposed || paused || document.hidden) return;
    const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0;
    lastTime = now;
    update(dt);
    controls.update();
    renderer.render(scene, camera);
    schedule();
  }
  function schedule() {
    if (rafId || disposed || paused || document.hidden) return;
    rafId = requestAnimationFrame(frame);
  }
  function renderNow() {
    if (disposed || paused || document.hidden) return;
    if (lastW === 0 || lastH === 0) resize();
    if (lastW === 0 || lastH === 0) return;
    renderer.render(scene, camera);
  }
  function stopLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    lastTime = 0;
  }

  // ---- resize -------------------------------------------------------------------------
  let resizeObserver = null;
  function resize() {
    const w = Math.max(0, Math.floor(root.clientWidth || container.clientWidth || 0));
    const h = Math.max(0, Math.floor(root.clientHeight || container.clientHeight || 0));
    if (w === lastW && h === lastH) return;
    lastW = w; lastH = h;
    if (w === 0 || h === 0) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.setSize(w, h, false);
    if (hasData) {
      applyOverviewFit();
      if (atOverview && !camTween) {
        camera.position.copy(overviewPos);
        controls.target.copy(overviewTarget);
        controls.update();
      }
    }
    renderNow();
  }
  resize();
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(function () { resize(); });
    resizeObserver.observe(root);
  } else {
    window.addEventListener('resize', resize);
  }

  // ---- pointer interaction ------------------------------------------------------------
  let pointerDown = null;

  function pickAt(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    ndcVec.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndcVec.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndcVec, camera);
    const ray = raycaster.ray;
    let best = null;
    let bestT = Infinity;
    for (let i = 0; i < planetList.length; i++) {
      const rec = planetList[i];
      if (rec.exploding) continue;
      rec.root.getWorldPosition(tmpV);
      tmpV2.copy(tmpV).sub(ray.origin);
      const b = tmpV2.dot(ray.direction);
      const pr = Math.max(rec.radius * 2.2, 0.7);
      const c = tmpV2.lengthSq() - pr * pr;
      if (c > 0 && b < 0) continue;
      const disc = b * b - c;
      if (disc < 0) continue;
      let t = b - Math.sqrt(disc);
      if (t < 0) t = b + Math.sqrt(disc);
      if (t < 0) continue;
      if (t < bestT) { bestT = t; best = rec; }
    }
    return best;
  }

  function moveTooltip(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const w = root.clientWidth || rect.width;
    const h = root.clientHeight || rect.height;
    let x = clientX - rect.left + 14;
    let y = clientY - rect.top + 14;
    if (x + 250 > w) x = Math.max(4, clientX - rect.left - 250);
    if (y + 40 > h) y = Math.max(4, clientY - rect.top - 40);
    tooltip.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointerDown = { x: e.clientX, y: e.clientY, button: e.button };
    setHover(null);
  }
  function onPointerMove(e) {
    if (pointerDown && e.pointerType === 'mouse' && (e.buttons & 1) === 0) pointerDown = null;
    if (pointerDown) return; // rotating / panning: not a hover
    if (e.pointerType === 'touch') return;
    const rec = pickAt(e.clientX, e.clientY);
    setHover(rec);
    if (rec) moveTooltip(e.clientX, e.clientY);
  }
  function onPointerUp(e) {
    const d = pointerDown;
    pointerDown = null;
    if (!d || d.button !== 0) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (dx * dx + dy * dy > 36) return; // a drag is not a click
    const rec = pickAt(e.clientX, e.clientY);
    if (rec) {
      selectedId = rec.id;
      onSelect(rec.data);
      focus(rec.id);
    } else {
      selectedId = null;
      onSelect(null);
    }
  }
  function onPointerLeave() {
    if (!pointerDown) setHover(null);
  }
  function onPointerCancel() {
    pointerDown = null;
    setHover(null);
  }
  function onControlsStart() {
    camTween = null;
    followActive = false;
    focusedId = null;
    atOverview = false;
    setHover(null);
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('pointerleave', onPointerLeave);
  controls.addEventListener('start', onControlsStart);

  function onVisibility() {
    if (document.hidden) {
      stopLoop();
    } else if (!paused && !disposed) {
      lastTime = 0;
      schedule();
    }
  }
  document.addEventListener('visibilitychange', onVisibility);
  schedule();

  // ---- public state ---------------------------------------------------------------------
  function setPaused(v) {
    if (disposed) return;
    const next = !!v;
    if (next === paused) return;
    paused = next;
    if (paused) {
      stopLoop();
      // No frames will run now: finish explosions so nobody waits for them.
      for (let i = 0; i < explosions.length; i++) explosions[i].t = explosions[i].dur;
      if (explosions.length) update(0);
    } else {
      lastTime = 0;
      schedule();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopLoop();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('resize', resize);
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (mq) {
      if (mq.removeEventListener) mq.removeEventListener('change', onMotionChange);
      else if (mq.removeListener) mq.removeListener(onMotionChange);
    }
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerCancel);
    canvas.removeEventListener('pointerleave', onPointerLeave);
    controls.removeEventListener('start', onControlsStart);
    controls.dispose();

    for (let i = 0; i < explosions.length; i++) explosions[i].resolve();
    explosions.length = 0;
    for (let i = 0; i < flashes.length; i++) {
      flashes[i].active = false;
      flashes[i].mat.dispose();
      scene.remove(flashes[i].sprite);
    }
    sysRecords.forEach(function (rec) {
      disposeLabel({ sprite: rec.label, mat: rec.labelMat, tex: rec.labelTex });
    });
    sysRecords.clear();
    if (freeLabelSprite) {
      disposeLabel({ sprite: freeLabelSprite, mat: freeLabelMat, tex: freeLabelTex });
      freeLabelSprite = null;
      freeLabelTex = null;
      freeLabelMat = null;
    }
    records.clear();
    planetList.length = 0;
    hoveredRec = null;
    for (let i = 0; i < sharedGeos.length; i++) sharedGeos[i].dispose();
    for (let i = 0; i < sharedMats.length; i++) sharedMats[i].dispose();
    for (let i = 0; i < sharedTexs.length; i++) sharedTexs[i].dispose();
    sharedGeos.length = 0;
    sharedMats.length = 0;
    sharedTexs.length = 0;
    renderer.dispose();
    if (typeof renderer.forceContextLoss === 'function') renderer.forceContextLoss();
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  return {
    setData: setData,
    focus: focus,
    explode: explode,
    setPaused: setPaused,
    dispose: dispose,
  };
}
