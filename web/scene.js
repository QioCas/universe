// scene.js - the 3D universe for the universe page.
// Contract: createScene(container, { onSelect, onHover, onMenu }) ->
// { setData, focus, back, select, setInset, rearrange, explode, setPaused, dispose }.
// Every star and planet floats on its own and can be dragged or thrown; only the sessions of a swarm circle, around it.
// Everything shared (geometry, materials, textures) to stay light on an integrated GPU.

import * as THREE from 'three';
import { dressPlanet, makePlanetMaterial, PALETTES } from './planets.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const TAU = Math.PI * 2;

// ---- palette ----------------------------------------------------------------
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

const SESSION_R_MIN = 0.2;
const SESSION_R_MAX = 0.70;
const UNKNOWN_RADIUS = 0.25; // no token counts in this range
const SWARM_RADIUS = 0.52;
const RING_OUTER = 1.58;       // of the ring of a swarm, times its radius
const NOTE_RADIUS = 0.60;
const NOTE_DONE_RADIUS = 0.44;
const MAX_MOONS = 12;
const AIR_SIZE = 3.3;          // glow around a planet, in radii

// A session share is a fraction of one tool's weight; 6% reaches the max radius.
const SESSION_SHARE_FULL = 0.06;

// tidy arrangement (world units): planets spiral out from their star, systems fill the plane
const STAR_RADIUS = 0.8;
const CLUSTER_BASE = 1.5;
const CLUSTER_STEP = 1.25;
const CLUSTER_GAP = 2.6;
const NOTE_GAP = 0.9;
const STAR_SHIFT = 0.9;        // how far Rearrange moves a star aside, so a project stays easy to find
const DRAWS = 24;              // arrangements tried until no star or name covers another
const STAR_LEVELS = 3.6;       // how far stars sit above or below the middle
const PLANET_LEVELS = 2.2;     // the same for planets, seen from their star
const LAYOUT_STRETCH = 1.5; // wider than deep, like the screen
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

// floating
const DRIFT_SPEED = 0.28;      // slow enough to click, and each one sways around its place
const STAR_DRIFT = 0.45;       // stars sway less than planets
const SETTLE_RATE = 2.6;       // how fast a thrown body slows down to its drift
const MAX_THROW = 12;
const FADE_STEPS = 10;         // shades between full and faded
const FADED = 0.1;             // what is left of everything outside the opened project
const FADE_TIME = 0.35;
const HAND_RATE = 32;          // how closely a held body keeps up with the pointer
const PUSH = 9;                // strength of bodies pushing each other apart
const REARRANGE_DURATION = 1.4;

// the sessions of a swarm on their path around it
const TEAM_SCALE = 0.7;        // they are drawn smaller than other sessions
const TEAM_INSIDE = 1.8;       // free for the swarm, its ring and its dots
const TEAM_GAP = 0.4;          // between two planets of a team, at least
const TEAM_SPEED = 0.16;       // radians per second
const TEAM_GLIDE = 2.6;        // how fast one gets to its place on the path
const TEAM_LAG = 1.8;          // farthest that one falls behind its moving swarm; less than any path is wide
const RING_TILT = new THREE.Euler(-Math.PI / 2 + 0.26, 0.12, 0.18); // the ring of a swarm and the paths around it
const PATH_X = new THREE.Vector3(1, 0, 0).applyEuler(RING_TILT);
const PATH_Y = new THREE.Vector3(0, 1, 0).applyEuler(RING_TILT);
const PATH_UP = new THREE.Vector3(0, 0, 1).applyEuler(RING_TILT);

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
  if (!isFiniteNumber(p.share)) return UNKNOWN_RADIUS;
  const share = clamp(p.share, 0, 1);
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
  const onMenu = typeof options.onMenu === 'function' ? options.onMenu : () => {};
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

  const bodyGeo = own(new THREE.IcosahedronGeometry(1, 6));   // 980 triangles, a smooth outline
  const moonGeo = own(new THREE.IcosahedronGeometry(1, 1));   // 80 triangles
  const ringGeo = own(new THREE.RingGeometry(1.24, RING_OUTER, 40));

  const planetMat = ownMat(makePlanetMaterial());
  // A thin glow of air around every planet, in its own hue.
  const airMats = {};
  for (const name of Object.keys(PALETTES)) {
    airMats[name] = ownMat(new THREE.SpriteMaterial({
      map: glowTex, color: PALETTES[name][0][1], transparent: true, opacity: 0.55,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
  }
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

  // Materials are shared, so fading a body means giving it a more transparent copy.
  const fadedMats = new Map(); // material -> its copies, faintest last
  function setMaterial(obj, mat) {
    obj.userData.mat = mat;
    obj.material = mat;
  }
  function fadedMat(mat, step) {
    if (step === 0) return mat;
    if (!fadedMats.has(mat)) fadedMats.set(mat, []);
    const copies = fadedMats.get(mat);
    if (!copies[step]) {
      const copy = ownMat(mat.clone());
      copy.transparent = true;
      copy.depthWrite = false;
      copy.opacity = mat.opacity * (1 - (1 - FADED) * step / FADE_STEPS);
      copies[step] = copy;
    }
    return copies[step];
  }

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
  const planetGroup = new THREE.Group();
  universeGroup.add(systemGroup);
  universeGroup.add(planetGroup);

  const sysRecords = new Map();   // id -> { id, name, root, label, labelTex, labelMat, labelY, ...body }
  const records = new Map();      // planet id -> record
  const planetList = [];          // records currently alive (not exploding)
  const swarmIds = new Set();     // of the swarms in the data

  let hasData = false;
  let lastSysSig = null;
  let lastRange;
  let systemsOrder = [];
  let selectedId = null;
  let hoveredRec = null;
  let focusedId = null;
  let followLast = new THREE.Vector3();
  let followActive = false;
  let fitCircles = [];
  let labelMaxF = 2.0;
  let atOverview = true;

  // overview camera + smooth tween state
  const overviewPos = new THREE.Vector3(0, 46, 70);
  const overviewTarget = new THREE.Vector3(0, 0, 0);
  let camTween = null;

  // what a panel covers on the right, in pixels: where the glide ends, where it began, where it is now
  let insetPx = 0, insetFrom = 0, insetNow = 0, insetT = 1;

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

  const MAX_LINKS = 400;
  const linkPos = new Float32Array(MAX_LINKS * 6);
  const linkGeo = own(new THREE.BufferGeometry());
  const linkAttr = new THREE.BufferAttribute(linkPos, 3);
  linkAttr.setUsage(THREE.DynamicDrawUsage);
  linkGeo.setAttribute('position', linkAttr);
  const links = new THREE.LineSegments(linkGeo, ownMat(new THREE.LineBasicMaterial({
    color: STAR_GLOW_COLOR, transparent: true, opacity: 0.32, depthWrite: false,
  })));
  links.frustumCulled = false;
  links.visible = false;
  scene.add(links);

  const selectRing = new THREE.Mesh(own(new THREE.RingGeometry(1, 1.045, 64)), ownMat(new THREE.MeshBasicMaterial({
    color: 0x8ec5ff, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthTest: false, depthWrite: false,
  })));
  selectRing.renderOrder = 20;
  selectRing.visible = false;
  scene.add(selectRing);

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

  // What every floating thing has: a place, a speed, a home in the tidy arrangement, its own sway.
  function makeBody(rootGroup, seed, radius) {
    return {
      root: rootGroup, radius: radius,
      vel: new THREE.Vector3(), home: new THREE.Vector3(), from: new THREE.Vector3(),
      sway: ['x', 'y', 'z'].map(function (axis) {
        return { w: 0.13 + hash01(seed, 'w' + axis) * 0.13, p: hash01(seed, 'p' + axis) * TAU };
      }),
      placed: false, fade: 0, fadeStep: 0,
      reach: 0, // of a swarm with its team around it
    };
  }

  function ensureSystemRecord(sys) {
    let rec = sysRecords.get(sys.id);
    const displayName = (sys.name != null && String(sys.name).length) ? String(sys.name) : String(sys.id);
    if (!rec) {
      const group = new THREE.Group();
      const star = new THREE.Mesh(bodyGeo);
      setMaterial(star, starMat);
      star.scale.setScalar(STAR_RADIUS);
      group.add(star);
      const glow = new THREE.Sprite();
      setMaterial(glow, starGlowMat);
      glow.scale.set(5.4, 5.4, 1);
      group.add(glow);
      const label = makeLabel(displayName, '#e6edff', 68);
      label.sprite.position.set(0, 3.3, 0);
      group.add(label.sprite);
      systemGroup.add(group);
      rec = Object.assign(makeBody(group, 'star|' + sys.id, STAR_RADIUS), {
        id: sys.id, isStar: true, name: displayName, star: star,
        label: label.sprite, labelTex: label.tex, labelMat: label.mat, labelY: 0,
        labelScale: 1,
      });
      sysRecords.set(sys.id, rec);
    } else if (rec.name !== displayName) {
      disposeLabel({ sprite: rec.label, mat: rec.labelMat, tex: rec.labelTex });
      const label = makeLabel(displayName, '#e6edff', 68);
      label.sprite.position.set(0, rec.labelY, 0);
      rec.root.add(label.sprite);
      rec.name = displayName;
      rec.label = label.sprite;
      rec.labelTex = label.tex;
      rec.labelMat = label.mat;
      rec.fadeStep = -1;
    }
    return rec;
  }

  // ---- planet visuals ---------------------------------------------------------
  function inTeam(p) { return p.kind === 'session' && !!p.swarm && swarmIds.has(String(p.swarm.id)); }

  function visualFor(p) {
    if (p.kind === 'note') {
      const colorName = NOTE_HEX[p.color] !== undefined ? p.color : 'gold';
      const done = !!p.done;
      return {
        radius: done ? NOTE_DONE_RADIUS : NOTE_RADIUS,
        material: done ? noteDoneMats[colorName] : noteActiveMats[colorName],
        haloMat: done ? null : haloMats[colorName],
        haloSize: 8.2,
        pulse: !done,
        ring: false,
        glowHex: NOTE_HEX[colorName],
        moonSize: 0.085,
      };
    }
    if (p.kind === 'swarm') {
      return {
        radius: SWARM_RADIUS,
        material: planetMat,
        look: 'swarm',
        haloMat: airMats.swarm,
        haloSize: AIR_SIZE,
        pulse: false,
        ring: true,
        glowHex: PALETTES.swarm[0][1],
        moonSize: 0.115,
      };
    }
    const look = PALETTES[p.tool] ? p.tool : 'other';
    return {
      radius: sessionRadius(p) * (inTeam(p) ? TEAM_SCALE : 1),
      material: planetMat,
      look: look,
      haloMat: airMats[look],
      haloSize: AIR_SIZE,
      pulse: false,
      ring: false,
      glowHex: PALETTES[look][0][1],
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
      + (p.system == null ? '' : p.system) + '\u0001' + (p.done ? '1' : '0') + (inTeam(p) ? 't' : '');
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
      const mesh = new THREE.Mesh(moonGeo);
      setMaterial(mesh, mat);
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
    setMaterial(rec.body, vis.material);
    if (vis.look) {
      dressPlanet(rec.body, vis.look, hash01(rec.id, 'look'), function () {
        const star = systemOf(rec.data);
        return star && star.root.position;
      });
    }
    if (vis.haloMat) {
      if (!rec.halo) {
        rec.halo = new THREE.Sprite();
        rec.halo.renderOrder = 4;
        rec.root.add(rec.halo);
      }
      setMaterial(rec.halo, vis.haloMat);
      rec.halo.visible = true;
      rec.haloSize = vis.haloSize;
      rec.halo.scale.set(rec.radius * vis.haloSize, rec.radius * vis.haloSize, 1);
    } else if (rec.halo) {
      rec.halo.visible = false;
    }
    if (vis.ring) {
      if (!rec.ring) {
        rec.ring = new THREE.Mesh(ringGeo);
        setMaterial(rec.ring, swarmRingMat);
        rec.ring.rotation.copy(RING_TILT);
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
    rec.fadeStep = 0; // the materials above are the full ones
  }

  function createPlanet(p) {
    const id = String(p.id);
    const vis = visualFor(p);
    const rootGroup = new THREE.Group();
    const body = new THREE.Mesh(bodyGeo, vis.material);
    rootGroup.add(body);
    const moonsGroup = new THREE.Group();
    rootGroup.add(moonsGroup);
    planetGroup.add(rootGroup);
    const rec = Object.assign(makeBody(rootGroup, id, vis.radius), {
      id: id, isStar: false, kind: p.kind, data: p, sig: planetSig(p), msig: moonsSig(p),
      body: body, ring: null, halo: null,
      moonsGroup: moonsGroup, moons: [],
      moonSize: vis.moonSize, pulse: vis.pulse, glowHex: vis.glowHex,
      pulsePhase: hash01(id, 'pulse') * TAU,
      hoverScale: 1, exploding: false,
      team: [], paths: [], pace: 0, orbit: null,
      spin: (0.12 + hash01(id, 'spin') * 0.2) * (hash01(id, 'way') < 0.8 ? 1 : -1),
    });
    body.rotation.set((hash01(id, 'tilt') - 0.5) * 0.9, hash01(id, 'turn') * TAU, (hash01(id, 'lean') - 0.5) * 0.9, 'ZXY');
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
    const shown = rec.radius * rec.hoverScale;
    applyVisual(rec, p, rebuild);
    rec.hoverScale = shown / rec.radius; // glides to the new size
  }

  // detach a record and free anything it owns (all planet geometry/materials are
  // shared; if a per-planet owned resource is ever added, release it here)
  function releaseRoot(rec) {
    if (rec.root.parent) rec.root.parent.remove(rec.root);
    rec.root.traverse(function (obj) {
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
    if (drag && drag.rec === rec) endDrag();
    if (focusedId === rec.id) {
      focusedId = null;
      followActive = false;
    }
    leaveSpot(rec);
  }

  function setHover(rec) {
    if (hoveredRec === rec) return;
    hoveredRec = rec;
    if (rec) {
      // A star already carries its name.
      tooltip.textContent = rec.data && rec.data.title != null ? String(rec.data.title) : '';
      tooltip.style.display = rec.isStar ? 'none' : 'block';
      canvas.style.cursor = 'pointer';
    } else {
      tooltip.style.display = 'none';
      canvas.style.cursor = '';
    }
    onHover(rec && !rec.isStar ? rec.data : null);
  }

  // ---- the sessions of a swarm ---------------------------------------------------
  // The swarm that a planet circles around, or null. One that is exploding lets go of its team.
  function leadOf(rec) {
    const lead = rec.orbit ? rec.orbit.lead : null;
    return lead && !lead.exploding && records.get(lead.id) === lead ? lead : null;
  }
  function headOf(rec) { return rec ? leadOf(rec) || rec : null; }
  function sizeOf(rec) { return Math.max(rec.radius, rec.reach); }

  // Who circles around whom, and how many paths that takes. Returns the planets that have left their swarm.
  function formTeams() {
    const left = [];
    planetList.forEach(function (rec) { rec.team = []; rec.reach = 0; });
    planetList.forEach(function (rec) {
      const lead = inTeam(rec.data) ? records.get(String(rec.data.swarm.id)) : null;
      if (lead && !lead.exploding) {
        lead.team.push(rec);
        if (rec.orbit && rec.orbit.lead === lead) return;
        rec.orbit = {
          lead: lead, angle: 0, dist: 0, off: new THREE.Vector3(), speed: new THREE.Vector3(),
          hub: null, flow: new THREE.Vector3(), center: new THREE.Vector3(), // see trail()
        };
        rec.tow = null;
        rec.loose = true;
        rec.vel.set(0, 0, 0);
      } else if (rec.orbit) {
        rec.orbit = null;
        left.push(rec);
      }
    });
    planetList.forEach(function (lead) {
      if (!lead.team.length) return;
      const big = lead.team.reduce(function (max, rec) { return Math.max(max, rec.radius); }, 0);
      lead.paths = [];
      let r = TEAM_INSIDE + big;
      for (let room = 0; room < lead.team.length; r += big * 2 + TEAM_GAP) {
        const fits = Math.floor(Math.PI / Math.asin((big + TEAM_GAP / 2) / r));
        lead.paths.push({ r: r, fits: fits });
        lead.reach = r + big;
        room += fits;
      }
    });
    return left;
  }

  // Spread a team evenly over its paths. Everyone keeps its place in the round, so nobody has to pass another.
  // `off` is how far it still is from its place: angle, distance, height. `dropped` was let go somewhere else.
  function seatTeam(lead, dropped) {
    let seats = lead.team.map(function (rec) {
      const o = rec.orbit;
      if (!o.hub) { o.hub = lead.root.position.clone(); o.center.copy(o.hub); }
      if (!rec.placed) return { o: o, a: hash01(rec.id, 'seat') * TAU, d: lead.reach + 2.5, h: 0, key: Infinity };
      tmpV.copy(rec.root.position).sub(o.center);
      const x = tmpV.dot(PATH_X), y = tmpV.dot(PATH_Y), d = Math.hypot(x, y);
      const moved = !o.dist || (rec === dropped && Math.abs(d - o.dist) > 0.5);
      return { o: o, a: Math.atan2(y, x), d: d, h: tmpV.dot(PATH_UP), key: moved ? d : o.dist };
    });
    const byAngle = function (a, b) { return a.a - b.a; };
    seats.sort(byAngle).forEach(function (seat, i) { seat.odd = i % 2; });
    // Those farther out get the outer path; when one path becomes two, every other one moves out.
    seats.sort(function (a, b) { return a.key === b.key ? a.odd - b.odd : a.key - b.key; });
    let room = lead.paths.reduce(function (sum, path) { return sum + path.fits; }, 0);
    lead.paths.forEach(function (path) {
      const n = Math.round(seats.length * path.fits / room);
      const mates = seats.slice(0, n).sort(byAngle);
      seats = seats.slice(n);
      room -= path.fits;
      const start = mates.reduce(function (sum, seat, i) { return sum + seat.a - TAU * i / n; }, 0) / n;
      mates.forEach(function (seat, i) {
        seat.o.angle = start + TAU * i / n;
        seat.o.dist = path.r;
        seat.o.off.set(seat.a - seat.o.angle, seat.d - path.r, seat.h);
      });
    });
    lead.team.forEach(function (rec) { rec.placed = true; });
  }
  function seatTeams() {
    planetList.forEach(function (rec) { if (rec.team.length) seatTeam(rec); });
  }

  // The middle of a member's path (`center`) comes after the swarm as if on a soft spring, like the planets of a
  // dragged star: it starts late, trails behind and catches up, each at its own pace. `hub` is the spring's free end.
  function trail(rec, dt) {
    const o = rec.orbit, at = o.lead.root.position;
    const h = Math.min(dt, 0.04), w = 6.5 + 2.5 * hash01(rec.id, 'tow');
    o.flow.addScaledVector(tmpV.copy(at).sub(o.hub), w * w * h).multiplyScalar(1 / (1 + 1.5 * w * h));
    o.hub.addScaledVector(o.flow, h);
    tmpV.copy(o.hub).sub(at);
    o.center.copy(at).addScaledVector(tmpV, 1 / Math.hypot(1, tmpV.length() / TEAM_LAG));
  }

  // After everything else has moved: a team goes along with its swarm. `jump`: right to its place.
  function moveTeams(dt, jump) {
    for (let i = 0; i < planetList.length; i++) {
      const lead = planetList[i];
      if (!lead.team.length) continue;
      const pace = isStill(lead) && !(drag && drag.moved && drag.rec === lead) ? 0 : TEAM_SPEED;
      lead.pace = reducedMotion ? 0 : lead.pace + (pace - lead.pace) * (1 - Math.exp(-dt * 7));
      for (let j = 0; j < lead.team.length; j++) {
        const rec = lead.team[j], o = rec.orbit;
        if (jump || reducedMotion) {
          o.off.set(0, 0, 0); o.speed.set(0, 0, 0); o.flow.set(0, 0, 0);
          o.hub.copy(lead.root.position); o.center.copy(o.hub);
        } else trail(rec, dt);
        if (rec.exploding || (drag && drag.rec === rec)) continue;
        o.angle += lead.pace * dt;
        o.speed.addScaledVector(o.off, -TEAM_GLIDE * TEAM_GLIDE * dt).multiplyScalar(1 / (1 + 2 * TEAM_GLIDE * dt));
        o.off.addScaledVector(o.speed, dt);
        const a = o.angle + o.off.x, d = o.dist + o.off.y;
        tmpV.copy(o.center).sub(lead.root.position).addScaledVector(PATH_X, Math.cos(a) * d)
          .addScaledVector(PATH_Y, Math.sin(a) * d).addScaledVector(PATH_UP, o.off.z);
        // One in front of a moving swarm is pushed along by it, not run over.
        const near = Math.min(d, lead.radius * RING_OUTER + rec.radius);
        if (tmpV.lengthSq() < near * near) tmpV.setLength(near);
        rec.root.position.copy(lead.root.position).add(tmpV);
      }
    }
  }

  // ---- tidy arrangement --------------------------------------------------------
  let lastW = 0, lastH = 0;
  const bounds = { x: 0, z: 0, rx: 20, ry: 7 + STAR_LEVELS, rz: 14 }; // where things may float freely

  function systemOf(p) {
    return p.system != null && sysRecords.has(p.system) ? sysRecords.get(p.system) : null;
  }

  // Every press of Rearrange draws another number, so the result differs a little each time.
  // It stays the same in between: new data must not move the homes.
  let shuffle = 0;
  function chance(id, what) { return hash01(id, what + shuffle); }
  function level(id) { return chance(id, 'level') * 2 - 1; } // -1 lowest, 1 highest

  // Newest nearest to the star, on a spiral that keeps neighbours apart, each at its own height. A swarm with
  // a team takes the first place with room for all of it. Homes are seen from the star here; returns the radius.
  function layCluster(center, list) {
    list.sort(function (a, b) {
      const x = String(a.data.last || ''), y = String(b.data.last || '');
      return x < y ? 1 : (x > y ? -1 : (a.id < b.id ? -1 : 1));
    });
    const used = new Set(), done = [];
    let count = list.length, r = 0;
    for (let i = 0; i < list.length; i++) {
      const rec = list[i];
      for (let k = 0; ; k++) {
        if (used.has(k)) continue;
        const d = CLUSTER_BASE + CLUSTER_STEP * Math.sqrt(k + 0.4) + (chance(rec.id, 'far') - 0.5) * 0.5;
        const a = k * GOLDEN_ANGLE + chance(center.id, 'turn') * TAU + (chance(rec.id, 'aside') - 0.5) * 0.5;
        const x = Math.cos(a) * d, z = Math.sin(a) * d;
        if (rec.reach && d < rec.reach + STAR_RADIUS + 0.8) continue;
        if (done.some(function (o) {
          return (rec.reach || o.reach) && Math.hypot(o.home.x - x, o.home.z - z) < sizeOf(rec) + sizeOf(o) + 0.8;
        })) continue;
        rec.home.set(x, level(rec.id) * Math.min(PLANET_LEVELS, 0.7 + d * 0.3), z);
        used.add(k);
        done.push(rec);
        count = Math.max(count, k + 1);
        if (rec.reach) r = Math.max(r, d + rec.reach + 0.3);
        break;
      }
    }
    return Math.max(r, clusterRadius(count));
  }
  function clusterRadius(count) {
    return count > 0 ? CLUSTER_BASE + CLUSTER_STEP * Math.sqrt(count) + 0.6 : 1.4;
  }

  // First free spot on a spiral from the middle: the biggest circles first, the loose notes in the gaps.
  function packCircles(circles) {
    const done = [];
    for (let i = 0; i < circles.length; i++) {
      const c = circles[i];
      for (let k = 0; ; k++) {
        const d = 0.9 * Math.sqrt(k), a = k * GOLDEN_ANGLE + 0.6;
        c.x = Math.cos(a) * d * LAYOUT_STRETCH;
        c.z = Math.sin(a) * d;
        let free = true;
        for (let j = 0; j < done.length && free; j++) {
          const o = done[j], gap = c.r + o.r + Math.min(c.gap, o.gap);
          free = (c.x - o.x) * (c.x - o.x) + (c.z - o.z) * (c.z - o.z) >= gap * gap;
        }
        if (free) break;
      }
      done.push(c);
    }
  }

  // Give every star and planet its home. Nothing moves here.
  function computeHomes() {
    const members = new Map();
    const loose = [];
    for (let i = 0; i < planetList.length; i++) {
      const rec = planetList[i];
      if (leadOf(rec)) continue; // goes with its swarm
      const sys = systemOf(rec.data);
      if (!sys) { loose.push(rec); continue; }
      if (!members.has(sys)) members.set(sys, []);
      members.get(sys).push(rec);
    }
    const circles = systemsOrder.map(function (id) {
      const sys = sysRecords.get(id);
      const list = members.get(sys) || [];
      return { rec: sys, list: list, r: layCluster(sys, list), gap: CLUSTER_GAP };
    });
    circles.sort(function (a, b) { return b.r - a.r || (a.rec.id < b.rec.id ? -1 : 1); });
    loose.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
    for (let i = 0; i < loose.length; i++) circles.push({ rec: loose[i], list: null, r: Math.max(1.1, loose[i].reach), gap: NOTE_GAP });
    packCircles(circles);

    fitCircles = [];
    labelMaxF = 2.2;
    let rx = 8, rz = 6;
    for (let i = 0; i < circles.length; i++) {
      const c = circles[i];
      const shift = c.list ? STAR_SHIFT : NOTE_GAP / 2;
      c.x += (chance(c.rec.id, 'x') * 2 - 1) * shift;
      c.z += (chance(c.rec.id, 'z') * 2 - 1) * shift;
      if (c.list) {
        c.rec.home.set(c.x, level(c.rec.id) * STAR_LEVELS, c.z);
        c.list.forEach(function (rec) { rec.home.add(c.rec.home); });
        const ly = 2.1 + c.r * 0.35;
        if (c.rec.labelY !== ly) {
          c.rec.labelY = ly;
          c.rec.label.position.set(0, ly, 0);
          c.rec.labelScale = 0;
        }
      } else {
        c.rec.home.set(c.x, level(c.rec.id) * STAR_LEVELS, c.z);
      }
      fitCircles.push({
        x: c.x, y: c.rec.home.y, z: c.z, r: c.r + 1.2, labelY: c.list ? c.rec.home.y + c.rec.labelY : null,
      });
      rx = Math.max(rx, Math.abs(c.x) + c.r);
      rz = Math.max(rz, Math.abs(c.z) + c.r);
    }
    bounds.rx = rx + 5;
    bounds.rz = rz + 5;
    applyOverviewFit();
  }

  // How much the stars, notes and names cover each other in the overview; 0 when all are clear.
  function clashes() {
    const boxes = [];
    function add(owner, x, y, z, halfW, halfH, isName) {
      const dx = x - overviewPos.x, dy = y - overviewPos.y, dz = z - overviewPos.z;
      const depth = Math.max(1, -(dy * CAM_SIN_E + dz * CAM_COS_E));
      const f = isName ? clamp(depth * camera.aspect * LABEL_SCALE_PER_ASPECT_DIST, LABEL_MIN_SCALE, labelMaxF) : 1;
      boxes.push({
        owner: owner, isName: isName, u: dx / depth, v: (dy * CAM_COS_E - dz * CAM_SIN_E) / depth,
        w: halfW * f / depth, h: halfH * f / depth,
      });
    }
    for (let i = 0; i < fitCircles.length; i++) {
      const c = fitCircles[i], size = c.labelY != null ? STAR_RADIUS : NOTE_RADIUS;
      add(i, c.x, c.y, c.z, size * 1.3, size * 1.3, false);
      if (c.labelY != null) add(i, c.x, c.labelY, c.z, LABEL_W * 0.32, LABEL_H * 0.3, true);
    }
    let sum = 0;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        if (a.owner === b.owner) continue;
        const w = Math.min(a.w, b.w) * 2, h = Math.min(a.h, b.h) * 2;
        const over = Math.min(w, a.w + b.w - Math.abs(a.u - b.u)) / w, down = Math.min(h, a.h + b.h - Math.abs(a.v - b.v)) / h;
        if (over > 0 && down > 0) sum += over * down;
      }
    }
    return sum;
  }

  // Draw arrangements until one is clear, else keep the clearest.
  function drawHomes(fresh) {
    let best = shuffle, least = Infinity;
    for (let i = 0; i < DRAWS && least > 0; i++) {
      if (fresh) shuffle = Math.random();
      else if (i > 0) shuffle = i;
      computeHomes();
      const sum = clashes();
      if (sum < least) { least = sum; best = shuffle; }
    }
    if (shuffle !== best) { shuffle = best; computeHomes(); }
  }

  // A star that arrives while things have been moved around: go outwards until no other star is near.
  function makeRoom(star) {
    const pos = star.root.position;
    const near = function (o) { return o !== star && o.placed && o.root.position.distanceTo(pos) < 7; };
    for (let k = 1; k < 200 && Array.from(sysRecords.values()).some(near); k++) {
      const d = 1.6 * Math.sqrt(k), a = k * GOLDEN_ANGLE;
      pos.set(star.home.x + Math.cos(a) * d, star.home.y, star.home.z + Math.sin(a) * d);
    }
  }

  function forEachBody(fn) {
    sysRecords.forEach(fn);
    for (let i = 0; i < planetList.length; i++) fn(planetList[i]);
  }

  let arranging = 0; // seconds left of the glide back home
  let touched = false; // something was dragged since the last arrangement
  function sendHome(jump) {
    endDrag();
    forEachBody(function (rec) {
      rec.vel.set(0, 0, 0);
      rec.tow = null;
      rec.loose = false;
      if (leadOf(rec)) { rec.loose = true; return; }
      if (jump || !rec.placed) rec.root.position.copy(rec.home);
      rec.from.copy(rec.root.position);
      rec.placed = true;
    });
    seatTeams();
    moveTeams(0, jump);
    arranging = jump ? 0 : REARRANGE_DURATION;
    touched = false;
  }

  function rearrange() {
    if (disposed || !hasData) return;
    drawHomes(true);
    sendHome(reducedMotion);
    focus(null);
  }

  // Fit the overview camera so systems + labels fill VIEW_FILL of the width or
  // height (whichever binds first), centred, for any aspect ratio and count.
  function applyOverviewFit() {
    const aspect = Math.max(0.2, camera.aspect || 1.6); // labels are sized by the whole view
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const sinE = CAM_SIN_E, cosE = CAM_COS_E;
    const circles = fitCircles;
    if (!circles.length) return; // nothing to show yet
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
    const kx = VIEW_FILL * tanHalf * freeAspect();
    const ky = VIEW_FILL * tanHalf;
    let D = 40, s = 0, A = 0, B = 0, Dx = 0;
    for (let iter = 0; iter < 8; iter++) {
      A = -Infinity; B = -Infinity; Dx = 1;
      for (let i = 0; i < circles.length; i++) {
        const c = circles[i];
        const relCx = c.x - cx, relCz = c.z - cz;
        // footprint of the whole cluster
        for (let k = 0; k < 24; k++) {
          const ang = k * TAU / 24;
          const rx = Math.cos(ang) * c.r, rz = Math.sin(ang) * c.r;
          const u = relCx + rx;
          const v = c.y * cosE - (relCz + rz) * sinE;
          const dep = c.y * sinE + (relCz + rz) * cosE;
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

    swarmIds.clear();
    incoming.forEach(function (p, id) { if (p.kind === 'swarm') swarmIds.add(id); });

    const sysSig = systemsIn.map(function (s) { return s.id; }).join('\u0002');

    // 1. remove planets that disappeared or changed kind
    const current = planetList.slice();
    for (let i = 0; i < current.length; i++) {
      const rec = current[i];
      const p = incoming.get(rec.id);
      if (!p || p.kind !== rec.kind) {
        removePlanetRecord(rec);
      }
    }

    // 2. systems: remove obsolete, add new, rename changed
    sysRecords.forEach(function (rec, id) {
      if (!sysIds.has(id)) {
        systemGroup.remove(rec.root);
        if (hoveredRec === rec) setHover(null);
        if (drag && drag.rec === rec) endDrag();
        disposeLabel({ sprite: rec.label, mat: rec.labelMat, tex: rec.labelTex });
        sysRecords.delete(id);
      }
    });
    for (let i = 0; i < systemsIn.length; i++) ensureSystemRecord(systemsIn[i]);
    systemsOrder = systemsIn.map(function (s) { return s.id; });

    // 3. add or update planets
    let added = 0;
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
        createPlanet(p);
        added++;
      }
    }

    // 4. everything keeps the place where it floats; new things start at home, next to their star.
    // Another range or many new planets need a new arrangement; so does another set of projects, unless
    // the user has moved things.
    const anotherView = firstLoad || data.range !== lastRange || added > Math.max(3, planetList.length / 4);
    const arrange = anotherView || (sysSig !== lastSysSig && !touched && !drag);
    lastRange = data.range;
    const left = formTeams();
    if (arrange) drawHomes(false);
    else computeHomes();
    if (arrange) sendHome(firstLoad || reducedMotion);
    else {
      forEachBody(function (rec) {
        if (rec.placed || leadOf(rec)) return;
        rec.root.position.copy(rec.home);
        if (rec.isStar) makeRoom(rec);
        const sys = rec.isStar ? null : systemOf(rec.data);
        if (sys) rec.root.position.add(sys.root.position).sub(sys.home);
        rec.placed = true;
      });
      // Without its swarm a session glides back to a place near its star.
      left.forEach(function (rec) {
        const star = systemOf(rec.data);
        if (!star || (drag && drag.rec === rec)) return;
        rec.tow = { star: star, offset: rec.home.clone().sub(star.home), stiffness: 2.5, near: 1 };
      });
      seatTeams();
      moveTeams(0);
    }

    // 5. drop references to removed planets
    if (selectedId != null && !records.has(selectedId)) {
      selectedId = null;
      onSelect(null);
    }
    if (hoveredRec && !hoveredRec.isStar && !records.has(hoveredRec.id)) setHover(null);

    lastSysSig = sysSig;
    if (firstLoad) {
      hasData = true;
      camera.position.copy(overviewPos);
      controls.target.copy(overviewTarget);
      atOverview = true;
      controls.update();
      lastTime = 0;
      renderNow();
    } else if (closeUp && (spotId == null || !bodyOf(spotId))) {
      focus(null); // what was open is gone
    } else if (closeUp && arrange && focusedId == null) {
      focus(spotId); // its project has glided somewhere else
    } else if (arrange && !closeUp && (anotherView || atOverview)) {
      focus(null);
    }
  }

  // ---- panel on the right ----------------------------------------------------------
  // A panel as wide as the view leaves nothing to centre in, so a fifth always counts as free.
  function covered(px) { return Math.min(px, lastW * 0.8); }
  function freeAspect() { return lastH ? Math.max(0.2, (lastW - covered(insetPx)) / lastH) : 1.6; }

  // Shifts the picture, not the camera: the projection matrix stays right for picking and dragging.
  function applyInset() {
    if (insetNow > 0) camera.setViewOffset(lastW, lastH, covered(insetNow) / 2, 0, lastW, lastH);
    else camera.clearViewOffset();
  }

  // Another free width: an opened star or team needs another distance to show its planets.
  function refit() {
    const id = camTween ? camTween.id : focusedId;
    const rec = id == null ? null : bodyOf(id);
    if (!rec || !(rec.isStar || rec.reach)) return;
    if (camTween) computeFocus(rec, camTween.offset);
    else focus(rec.id);
  }

  function setInset(px) {
    const next = Number.isFinite(px) && px > 0 ? px : 0;
    if (disposed || next === insetPx) return;
    insetPx = next;
    insetFrom = insetNow;
    insetT = 0;
    if (!hasData) return;
    applyOverviewFit();
    if (atOverview) focus(null);
    else refit();
  }

  // ---- camera focus --------------------------------------------------------------
  const focusOffsetVec = new THREE.Vector3();
  function computeFocus(rec, outOffset) {
    // Keep looking from the same side and only come closer, so that a click does not spin the view.
    rec.root.getWorldPosition(tmpV);
    outOffset.copy(camera.position).sub(controls.target);
    if (rec.isStar || rec.reach) {
      // Far enough to see all its planets, but not one that was thrown far away.
      let r = Math.max(3, rec.reach);
      planetList.forEach(function (p) {
        if (rec.isStar && systemOf(p.data) === rec) r = Math.max(r, p.root.position.distanceTo(tmpV) + p.radius);
      });
      const narrow = Math.min(1, freeAspect());
      const half = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * narrow;
      outOffset.setLength(clamp((r + 1) / (half * VIEW_FILL), 11, 40 / narrow));
      return;
    }
    const near = clamp(rec.radius * 14 + 9, 11, 19);
    outOffset.setLength(Math.min(outOffset.length(), near));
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

  let closeUp = false; // a planet or star was opened and the view has not gone back yet
  let spotId = null;   // that planet or star: everything outside its project is faded
  function bodyOf(id) { return records.get(id) || sysRecords.get(id) || null; }
  function spotStar() {
    const rec = spotId == null ? null : bodyOf(spotId);
    return !rec || rec.isStar ? rec : systemOf(rec.data);
  }
  // The opened planet is gone, its project stays open.
  function leaveSpot(rec) {
    if (spotId !== rec.id) return;
    const sys = systemOf(rec.data);
    spotId = sys ? sys.id : null;
  }
  function isLit(rec, star) {
    if (spotId == null || !bodyOf(spotId)) return true;
    return rec.id === spotId || (star !== null && (rec.isStar ? rec : systemOf(rec.data)) === star);
  }
  function updateFades(dt) {
    const star = spotStar();
    forEachBody(function (rec) {
      const goal = isLit(rec, star) ? 0 : 1;
      if (rec.fade !== goal) {
        const change = reducedMotion ? 1 : dt / FADE_TIME;
        rec.fade = goal > rec.fade ? Math.min(goal, rec.fade + change) : Math.max(goal, rec.fade - change);
      }
      const step = Math.round(rec.fade * FADE_STEPS);
      if (step === rec.fadeStep) return;
      rec.fadeStep = step;
      rec.root.traverse(function (obj) {
        if (obj.userData.mat) obj.material = fadedMat(obj.userData.mat, step);
      });
      if (rec.labelMat) rec.labelMat.opacity = 0.95 * (1 - 0.86 * step / FADE_STEPS);
    });
  }

  // Back to the whole view; false when it is there already.
  function back() {
    if (!closeUp) return false;
    focus(null);
    return true;
  }

  function focus(id) {
    if (disposed) return;
    const pid = id == null ? null : String(id);
    let rec = null;
    if (pid != null) {
      rec = bodyOf(pid);
      if (!rec || rec.exploding) return;
    }
    closeUp = !!rec;
    spotId = pid;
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
    leaveSpot(rec);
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

  // ---- floating --------------------------------------------------------------------
  const bodies = [];
  function moveBodies(dt) {
    if (dt <= 0) return;
    bodies.length = 0;
    forEachBody(function (rec) { if (!leadOf(rec)) bodies.push(rec); });
    if (drag) moveHeld(dt);

    const gliding = arranging > 0;
    let ease = 1;
    if (gliding) {
      arranging = Math.max(0, arranging - dt);
      const e = 1 - arranging / REARRANGE_DURATION;
      ease = e * e * (3 - 2 * e);
    }

    // Bodies that touch push each other apart; stars and whatever is held stay put.
    for (let i = 0; i < bodies.length && !gliding; i++) {
      const a = bodies[i], pa = a.root.position;
      for (let j = i + 1; j < bodies.length; j++) {
        const b = bodies[j], pb = b.root.position;
        const reach = sizeOf(a) + sizeOf(b) + 0.45;
        const dx = pa.x - pb.x;
        if (dx > reach || dx < -reach) continue;
        const dz = pa.z - pb.z;
        if (dz > reach || dz < -reach) continue;
        const dy = pa.y - pb.y;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= reach * reach) continue;
        const d = Math.sqrt(d2);
        const f = PUSH * dt * (1 - d / reach) / (d || 1);
        const ux = d ? dx * f : f, uy = dy * f, uz = dz * f;
        if (!a.isStar) { a.vel.x += ux; a.vel.y += uy; a.vel.z += uz; }
        if (!b.isStar) { b.vel.x -= ux; b.vel.y -= uy; b.vel.z -= uz; }
        if (d && (a.reach || b.reach)) keepOut(a, b, dx / d, dy / d, dz / d);
      }
    }

    for (let i = 0; i < bodies.length; i++) {
      const rec = bodies[i], v = rec.vel, p = rec.root.position;
      if (drag && drag.rec === rec) continue;
      if (gliding && !rec.loose) { p.lerpVectors(rec.from, rec.home, ease); continue; }
      if (rec.tow && towed(rec, dt)) continue;
      // The one being pointed at or read holds still, so it is easy to click.
      const still = reducedMotion || isStill(rec);
      const speed = still ? 0 : DRIFT_SPEED * (rec.isStar ? STAR_DRIFT : 1);
      const s = rec.sway;
      const k = 1 - Math.exp(-dt * (still ? 7 : SETTLE_RATE));
      v.x += (speed * Math.sin(animTime * s[0].w + s[0].p) - v.x) * k;
      v.y += (speed * 0.9 * Math.sin(animTime * s[1].w + s[1].p) - v.y) * k;
      v.z += (speed * Math.sin(animTime * s[2].w + s[2].p) - v.z) * k;
      // Far outside, a soft pull back so that nothing gets lost.
      const ox = (p.x - bounds.x) / bounds.rx, oy = p.y / bounds.ry, oz = (p.z - bounds.z) / bounds.rz;
      const out = Math.sqrt(ox * ox + oy * oy + oz * oz);
      if (out > 1) {
        const pull = Math.min(3, (out - 1) * 6) * dt;
        v.x -= ox * pull; v.y -= oy * pull; v.z -= oz * pull;
      }
      p.addScaledVector(v, dt);
    }
    moveTeams(dt);
  }

  // Pointed at, held or read: the body itself, or one of its team.
  function isStill(rec) {
    return rec === headOf(hoveredRec) || rec === headOf(drag && drag.rec) || rec === headOf(records.get(selectedId));
  }

  // Pushing is too soft to stop what flies at a team: it goes no deeper. A planet gives way to a team,
  // a team to a star or to the one in the hand. (x, y, z) points from b to a.
  function keepOut(a, b, x, y, z) {
    const closing = (a.vel.x - b.vel.x) * x + (a.vel.y - b.vel.y) * y + (a.vel.z - b.vel.z) * z;
    if (closing >= 0) return;
    const weight = function (rec) { return rec.isStar || (drag && drag.rec === rec) ? 2 : (rec.reach ? 1 : 0); };
    const wa = weight(a), wb = weight(b);
    if (wa === 2 && wb === 2) return;
    const share = wa === wb ? 0.5 : (wa < wb ? 1 : 0); // how much of it a gives up
    a.vel.x -= x * closing * share; a.vel.y -= y * closing * share; a.vel.z -= z * closing * share;
    const rest = closing * (1 - share);
    b.vel.x += x * rest; b.vel.y += y * rest; b.vel.z += z * rest;
  }

  // The held body glides to the pointer; its speed is what a throw keeps.
  function moveHeld(dt) {
    const pos = drag.rec.root.position, v = drag.rec.vel;
    tmpV.copy(drag.goal).sub(pos).multiplyScalar(reducedMotion ? 1 : 1 - Math.exp(-dt * HAND_RATE));
    pos.add(tmpV);
    v.lerp(tmpV.divideScalar(dt), 1 - Math.exp(-dt * 18)).clampLength(0, MAX_THROW);
  }

  // A planet follows its dragged star (or goes back to its star) as if on a soft spring: it starts late, trails behind,
  // swings a little and settles. Near and small ones keep up better. False = it floats freely again.
  function towed(rec, dt) {
    const tow = rec.tow, star = tow.star, p = rec.root.position, v = rec.vel;
    if (systemOf(rec.data) !== star) { rec.tow = null; return false; }
    tmpV.copy(star.root.position).add(tow.offset);
    if (reducedMotion) { p.copy(tmpV); v.set(0, 0, 0); }
    tmpV.sub(p);
    const held = drag && drag.rec === star;
    if (!held && tmpV.lengthSq() < tow.near && v.lengthSq() < 0.1) { rec.tow = null; return false; }
    const h = Math.min(dt, 0.04), w = tow.stiffness;
    v.addScaledVector(tmpV, w * w * h).multiplyScalar(1 / (1 + 1.5 * w * h));
    p.addScaledVector(v, h);
    return true;
  }

  // Thin lines from a star or swarm to its planets, for the one under the pointer or the selected one.
  function updateLinks() {
    const rec = (drag && drag.rec) || hoveredRec || records.get(selectedId) || null;
    let n = 0;
    for (let i = 0; rec && i < planetList.length && n < MAX_LINKS; i++) {
      const p = planetList[i], hub = leadOf(p) || systemOf(p.data);
      if (!hub || (p !== rec && hub !== rec)) continue;
      const a = hub.root.position, b = p.root.position, k = n * 6;
      linkPos[k] = a.x; linkPos[k + 1] = a.y; linkPos[k + 2] = a.z;
      linkPos[k + 3] = b.x; linkPos[k + 4] = b.y; linkPos[k + 5] = b.z;
      n++;
    }
    links.visible = n > 0;
    if (n > 0) {
      linkGeo.setDrawRange(0, n * 2);
      linkAttr.needsUpdate = true;
    }
    const sel = records.get(selectedId);
    selectRing.visible = !!sel && !sel.exploding;
    if (selectRing.visible) {
      selectRing.position.copy(sel.root.position);
      selectRing.quaternion.copy(camera.quaternion);
      selectRing.scale.setScalar(sel.radius * (sel.ring && sel.ring.visible ? 1.75 : 1.4) + 0.12);
    }
  }

  // ---- frame update ----------------------------------------------------------------

  function update(dt) {
    if (!reducedMotion) animTime += dt;

    moveBodies(dt);
    for (let i = 0; i < planetList.length; i++) {
      const rec = planetList[i];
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
        let hs = rec.radius * rec.haloSize * (0.5 + 0.5 * rec.hoverScale);
        if (rec.pulse && !reducedMotion) hs *= 1 + 0.16 * Math.sin(animTime * 1.9 + rec.pulsePhase);
        rec.halo.scale.set(hs, hs, 1);
      }
      if (!reducedMotion) {
        rec.body.rotation.y += rec.spin * dt;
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
        targetRec = bodyOf(tw.id);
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
      const rec = bodyOf(focusedId);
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

    if (insetT < 1) {
      insetT = reducedMotion ? 1 : Math.min(1, insetT + dt / FOCUS_DURATION);
      insetNow = insetFrom + (insetPx - insetFrom) * insetT * insetT * (3 - 2 * insetT);
      applyInset();
    }

    updateLinks();
    updateFades(dt);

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
      const at = sr.root.position;
      const dx = camera.position.x - at.x;
      const dy = camera.position.y - at.y - sr.labelY;
      const dz = camera.position.z - at.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const f = clamp(d * camera.aspect * LABEL_SCALE_PER_ASPECT_DIST, LABEL_MIN_SCALE, labelMaxF);
      if (Math.abs(f - sr.labelScale) > 0.015) {
        sr.labelScale = f;
        sr.label.scale.set(LABEL_W * f, LABEL_H * f, 1);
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
    applyInset(); // updates the projection matrix too
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.setSize(w, h, false);
    if (hasData) {
      applyOverviewFit();
      if (atOverview && !camTween) {
        camera.position.copy(overviewPos);
        controls.target.copy(overviewTarget);
        controls.update();
      } else refit();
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

  let drag = null; // { rec, id, moved, grip, goal }
  const dragPlane = new THREE.Plane();
  const dragPoint = new THREE.Vector3();

  function rayAt(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    ndcVec.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndcVec.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndcVec, camera);
    return raycaster.ray;
  }

  // Move in the plane that faces the camera, so the body stays under the pointer.
  function startDrag(rec, e) {
    camera.getWorldDirection(tmpV);
    dragPlane.setFromNormalAndCoplanarPoint(tmpV, rec.root.position);
    if (!rayAt(e.clientX, e.clientY).intersectPlane(dragPlane, dragPoint)) return;
    drag = {
      rec: rec, id: e.pointerId, moved: false,
      grip: rec.root.position.clone().sub(dragPoint), goal: rec.root.position.clone(),
    };
    rec.vel.set(0, 0, 0);
    rec.tow = null;
    rec.loose = true;
    controls.enabled = false; // before OrbitControls sees this press
  }

  // A star brings its planets along.
  function towPlanets(star) {
    planetList.forEach(function (p) {
      if (p.exploding || leadOf(p) || systemOf(p.data) !== star) return;
      p.loose = true;
      if (p.tow) return; // still catching up with the last drag
      const offset = arranging > 0 ? p.home.clone().sub(star.home) : p.root.position.clone().sub(star.root.position);
      const pace = 0.88 + 0.24 * hash01(p.id, 'tow');
      p.tow = { star: star, offset: offset, near: 0.01, stiffness: pace * clamp(13 - offset.length() * 0.6 - p.radius * 3, 6, 12) };
    });
  }

  function moveDrag(e) {
    if (!drag.moved) {
      const dx = e.clientX - pointerDown.x, dy = e.clientY - pointerDown.y;
      if (dx * dx + dy * dy <= 36) return; // still a click
      drag.moved = true;
      touched = true;
      camTween = null;
      followActive = false;
      focusedId = null;
      atOverview = false;
      canvas.style.cursor = 'grabbing';
      if (drag.rec.isStar) towPlanets(drag.rec);
    }
    if (!rayAt(e.clientX, e.clientY).intersectPlane(dragPlane, dragPoint)) return;
    drag.goal.copy(dragPoint).add(drag.grip);
  }

  // Let go: the body keeps the speed of the hand, then settles into its drift.
  function endDrag(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    controls.enabled = true;
    canvas.style.cursor = '';
    if (!d.moved || !e || reducedMotion) d.rec.vel.set(0, 0, 0);
    const lead = leadOf(d.rec);
    if (lead) seatTeam(lead, d.rec); // back to the path
  }

  // The body under the pointer. A near miss counts for small ones, but never hides one that is hit.
  function pickAt(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    const ray = rayAt(clientX, clientY);
    const star = spotStar();
    let best = null, bestMiss = Infinity, bestT = Infinity;
    forEachBody(function (rec) {
      if (!isLit(rec, star)) return; // faded: a click there is a click on empty space
      tmpV2.copy(rec.root.position).sub(ray.origin);
      const t = tmpV2.dot(ray.direction);
      if (t < 0) return;
      const miss = Math.max(0, Math.sqrt(Math.max(0, tmpV2.lengthSq() - t * t)) - rec.radius);
      if (miss > 0.4 || miss > bestMiss || (miss === bestMiss && t > bestT)) return;
      best = rec; bestMiss = miss; bestT = t;
    });
    return best;
  }

  function moveTooltip(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const w = (root.clientWidth || rect.width) - insetPx; // not under the panel
    const h = root.clientHeight || rect.height;
    let x = clientX - rect.left + 14;
    let y = clientY - rect.top + 14;
    if (x + 250 > w) x = Math.max(4, clientX - rect.left - 250);
    if (y + 40 > h) y = Math.max(4, clientY - rect.top - 40);
    tooltip.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  }

  function planetUnderMouse(e) {
    const rec = e.target === canvas && e.button === 2 ? pickAt(e.clientX, e.clientY) : null;
    return rec && !rec.isStar && !rec.exploding ? rec : null;
  }
  function onContextMenu(e) {
    const rec = planetUnderMouse(e);
    if (!rec) return;
    e.preventDefault();
    setHover(null);
    onMenu(rec.data, e);
  }
  function onPointerDown(e) {
    if (planetUnderMouse(e)) { e.stopPropagation(); return; } // for the menu; OrbitControls would move the view
    if (e.target !== canvas || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (drag || !e.isPrimary) return; // a second finger zooms
    pointerDown = { x: e.clientX, y: e.clientY, button: e.button };
    const rec = pickAt(e.clientX, e.clientY);
    setHover(null);
    if (rec) {
      startDrag(rec, e);
      if (drag) canvas.setPointerCapture(e.pointerId);
    }
  }
  function onPointerMove(e) {
    if (pointerDown && e.pointerType === 'mouse' && (e.buttons & 1) === 0) { pointerDown = null; endDrag(); }
    if (drag) { if (e.pointerId === drag.id) moveDrag(e); return; }
    if (pointerDown) return; // rotating / panning: not a hover
    if (e.pointerType === 'touch') return;
    const rec = pickAt(e.clientX, e.clientY);
    setHover(rec);
    if (rec) moveTooltip(e.clientX, e.clientY);
  }
  function onPointerUp(e) {
    const d = pointerDown;
    if (drag && e.pointerId !== drag.id) return;
    const held = drag;
    pointerDown = null;
    endDrag(e);
    if (!d || d.button !== 0 || (held && held.moved)) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (dx * dx + dy * dy > 36) return; // a drag is not a click
    const rec = held ? held.rec : null;
    if (rec && rec.isStar) {
      if (onSelect({ id: rec.id, name: rec.name, kind: 'system' }) === false) return;
      selectedId = null;
      focus(rec.id);
    } else if (rec && !rec.exploding) {
      if (onSelect(rec.data) === false) return; // the page keeps what it shows
      selectedId = rec.id;
      focus(rec.id);
    } else {
      // Empty space: put the planet back and return to the whole view.
      if (onSelect(null) === false) return;
      selectedId = null;
      back();
    }
  }
  function onPointerLeave() {
    if (!pointerDown) setHover(null);
  }
  function onPointerCancel() {
    pointerDown = null;
    endDrag();
    setHover(null);
  }
  function onControlsStart() {
    camTween = null;
    followActive = false;
    focusedId = null;
    atOverview = false;
    setHover(null);
  }

  root.addEventListener('pointerdown', onPointerDown, true); // ahead of OrbitControls
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('contextmenu', onContextMenu);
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
    root.removeEventListener('pointerdown', onPointerDown, true);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerCancel);
    canvas.removeEventListener('pointerleave', onPointerLeave);
    canvas.removeEventListener('contextmenu', onContextMenu);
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
    rearrange: rearrange,
    back: back,
    select: function (id) { selectedId = id == null ? null : String(id); },
    setInset: setInset,
    explode: explode,
    setPaused: setPaused,
    dispose: dispose,
  };
}
