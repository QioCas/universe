// planets.js — how a planet looks: one shader draws them all, each from its own seed.
// Bands, land and clouds, or cratered rock; lit by the planet's own star, with a rim of air.
import * as THREE from 'three';

// dark, main, light, accent. The hue tells the tool; the seed picks a palette and a surface.
export const PALETTES = {
  claude: [
    [0x6b2f1c, 0xd97757, 0xf4c8a2, 0xfff1de],
    [0x4f2018, 0xc0583a, 0xeaa477, 0xffdcb4],
    [0x7d3d22, 0xe0935c, 0xf8dfc4, 0xb5402b],
  ],
  opencode: [
    [0x14294f, 0x3f78c9, 0x9ccaf6, 0xf2f9ff],
    [0x1b2456, 0x5a70d8, 0xadbcff, 0xeef1ff],
    [0x0d3450, 0x2f93bd, 0x92e1ee, 0xf4ffff],
  ],
  agy: [
    [0x10392f, 0x2fa07c, 0xa3e4bf, 0xf4ffea],
    [0x25421b, 0x68a64a, 0xd2e79f, 0xfff8d2],
    [0x0c3a40, 0x37ab99, 0xb9f0de, 0xffffff],
  ],
  swarm: [[0x2b2154, 0x7b69dc, 0xc4b8ff, 0xf5f0ff]],
  other: [[0x2c323d, 0x74808f, 0xbcc6d4, 0xf0f4fa]],
};

const VERTEX = /* glsl */`
varying vec3 vPoint;
varying vec3 vWorld;
varying vec3 vNormalW;
void main() {
  vPoint = position;
  vNormalW = mat3(modelMatrix) * position;
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

const FRAGMENT = /* glsl */`
uniform vec3 uColors[4];
uniform vec3 uLight;   // where the light comes from, in the world
uniform float uSeed;
uniform float uDetail; // 0 for a dot of a few pixels, 1 for a large disc
uniform float uOpacity;
varying vec3 vPoint;
varying vec3 vWorld;
varying vec3 vNormalW;

float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}
// The fine layers fade out on small discs, where they would only flicker.
float layers(vec3 p) {
  float sum = noise(p) * 0.48 + noise(p * 2.1 + 7.3) * 0.25;
  sum += (mix(0.5, noise(p * 4.3 + 3.1), uDetail)) * 0.17;
  sum += (mix(0.5, noise(p * 9.1 + 1.7), uDetail * uDetail)) * 0.1;
  return sum;
}

vec3 bands(vec3 p, vec3 seed) {
  float swirl = layers(p * vec3(1.6, 3.2, 1.6) + seed) - 0.5;
  float y = p.y + swirl * 0.22;
  float wide = noise(vec3(y * 3.4, seed.xy));
  float thin = noise(vec3(y * 9.0, seed.yz));
  vec3 c = mix(uColors[0], uColors[1], smoothstep(0.18, 0.48, wide));
  c = mix(c, uColors[2], smoothstep(0.5, 0.78, wide * 0.65 + thin * 0.4));
  c = mix(c, uColors[1], 0.35 * smoothstep(0.45, 0.8, thin));
  // one storm
  vec3 eye = normalize(vec3(sin(seed.x), -0.34 + 0.2 * sin(seed.y), cos(seed.x)));
  float storm = length((p - eye) * vec3(1.0, 1.9, 1.0) + swirl * 0.12);
  return mix(uColors[3], c, smoothstep(0.16, 0.34, storm));
}

vec3 land(vec3 p, vec3 seed) {
  float h = layers(p * 1.7 + seed);
  vec3 c = mix(uColors[0], uColors[1] * 0.75, smoothstep(0.25, 0.47, h));
  c = mix(c, uColors[1] * 1.12, smoothstep(0.48, 0.52, h));
  c = mix(c, uColors[2], smoothstep(0.58, 0.74, h));
  c = mix(c, uColors[3], smoothstep(0.74, 0.86, abs(p.y) + (h - 0.5) * 0.35)); // ice at the poles
  float cloud = layers(p * vec3(2.2, 3.4, 2.2) + seed.zxy + 11.0);
  return mix(c, vec3(1.0), 0.62 * smoothstep(0.56, 0.7, cloud));
}

// Round pits with a bright rim: x darkens, y lightens.
vec2 craters(vec3 p) {
  vec3 cell = floor(p);
  vec2 sum = vec2(0.0);
  for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) for (int z = -1; z <= 1; z++) {
    vec3 c = cell + vec3(x, y, z);
    float size = hash(c + 4.7);
    vec3 middle = c + 0.2 + 0.6 * vec3(hash(c + 1.3), hash(c + 2.9), hash(c + 3.7));
    float d = length(p - middle) / (0.18 + 0.34 * size * size);
    sum = max(sum, vec2(1.0 - smoothstep(0.55, 0.95, d), smoothstep(0.7, 0.98, d) * (1.0 - smoothstep(0.98, 1.3, d))));
  }
  return sum;
}

vec3 rock(vec3 p, vec3 seed) {
  float h = layers(p * 2.3 + seed);
  vec3 c = mix(uColors[0] * 1.3, uColors[1], smoothstep(0.3, 0.6, h));
  c = mix(c, uColors[2], 0.6 * smoothstep(0.52, 0.75, h));
  vec2 pit = craters(p * 2.1 + seed.zxy);
  return mix(mix(c, uColors[0], pit.x * 0.6), uColors[2], pit.y * 0.55);
}

void main() {
  vec3 p = normalize(vPoint), n = normalize(vNormalW);
  vec3 toEye = normalize(cameraPosition - vWorld);
  vec3 toLight = normalize(normalize(uLight - vWorld) + toEye * 0.8); // never the dark side only
  vec3 seed = fract(uSeed * vec3(7.13, 13.7, 31.1)) * 40.0;
  float kind = fract(uSeed * 53.7);
  vec3 c = kind < 0.4 ? bands(p, seed) : (kind < 0.75 ? land(p, seed) : rock(p, seed));

  float day = dot(n, toLight);
  vec3 lit = c * (0.17 + 1.13 * smoothstep(-0.15, 0.85, day));
  float edge = 1.0 - max(dot(n, toEye), 0.0);
  vec3 air = mix(uColors[1], uColors[2], 0.6);
  lit += air * (pow(edge, 2.6) * 0.9 * smoothstep(-0.35, 0.7, day));
  gl_FragColor = vec4(lit, uOpacity);
  #include <colorspace_fragment>
}`;

const colorCache = new Map();
function colorsOf(name, seed) {
  const options = PALETTES[name] || PALETTES.other;
  const key = name + Math.floor(((seed * 17.3) % 1) * options.length);
  if (!colorCache.has(key)) colorCache.set(key, options[Number(key.slice(name.length))].map((hex) => new THREE.Color(hex)));
  return colorCache.get(key);
}

export function makePlanetMaterial() {
  return new THREE.ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    uniforms: {
      uColors: { value: colorsOf('other', 0) },
      uLight: { value: new THREE.Vector3() },
      uSeed: { value: 0 },
      uDetail: { value: 1 },
      uOpacity: { value: 1 },
    },
  });
}

// All planets share the material, so each one hands over its own values just before it is drawn.
// lightOf() gives the place of its star, or null.
export function dressPlanet(mesh, name, seed, lightOf) {
  const colors = colorsOf(name, seed);
  mesh.onBeforeRender = function (renderer, scene, camera, geometry, material) {
    const u = material.uniforms;
    if (!u || !u.uSeed) return;
    const star = lightOf();
    u.uColors.value = colors;
    u.uSeed.value = seed;
    if (star) u.uLight.value.copy(star);
    else u.uLight.value.copy(camera.position).add(FROM_ABOVE);
    const pixels = mesh.scale.x * renderer.domElement.height / camera.position.distanceTo(mesh.getWorldPosition(at));
    u.uDetail.value = THREE.MathUtils.clamp((pixels - 8) / 40, 0, 1);
    u.uOpacity.value = material.opacity;
    material.uniformsNeedUpdate = true;
  };
}
const FROM_ABOVE = new THREE.Vector3(-30, 60, 20);
const at = new THREE.Vector3();
