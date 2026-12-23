import * as THREE from 'three';
import { addOutline } from './npr';
import type { EasterEgg, Landmark, MaterialFactory, ParkZone, SurfaceType, TrackSample, TrailDifficulty, World, WorldCollider } from './types';

// SUNBREAK mountain. Eroded terrain carved by a 4-trail MTB bike park featuring
// blueprint-grade berms, tabletops, rollers, ladder bridges, skinnies, wooden drops,
// a dynamic teeter-totter seesaw, angled wallrides, rock gardens, and rock slabs.
const SIZE = 257, DOMAIN = 3200, MIN_X = -1600, MIN_Z = -2400;
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t ^= t + Math.imul(t ^ t >>> 7, 61 | t);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function hash(x: number, y: number) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return n - Math.floor(n);
}
function noise(x: number, y: number) {
  const a = Math.floor(x), b = Math.floor(y);
  let u = x - a, v = y - b;
  u = u * u * (3 - 2 * u);
  v = v * v * (3 - 2 * v);
  return THREE.MathUtils.lerp(
    THREE.MathUtils.lerp(hash(a, b), hash(a + 1, b), u),
    THREE.MathUtils.lerp(hash(a, b + 1), hash(a + 1, b + 1), u),
    v
  );
}
function smooth(a: number, b: number, x: number) {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

function erode(field: Float32Array) {
  const rand = rng(7321), stride = SIZE;
  const sample = (x: number, y: number) => {
    const ix = Math.floor(x), iy = Math.floor(y), u = x - ix, v = y - iy, k = iy * stride + ix;
    const a = field[k], b = field[k + 1], c = field[k + stride], d = field[k + stride + 1];
    return {
      h: a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v,
      gx: (b - a) * (1 - v) + (d - c) * v,
      gy: (c - a) * (1 - u) + (d - b) * u,
    };
  };
  for (let drop = 0; drop < 14500; drop++) {
    let x = 2 + rand() * (SIZE - 5), y = 2 + rand() * (SIZE - 5), dx = 0, dy = 0, speed = 1, water = 1, sediment = 0;
    for (let life = 0; life < 38; life++) {
      const old = sample(x, y);
      dx = dx * .16 - old.gx * .84;
      dy = dy * .16 - old.gy * .84;
      const len = Math.hypot(dx, dy);
      if (len < 1e-5) break;
      dx /= len; dy /= len;
      const nx = x + dx, ny = y + dy;
      if (nx < 2 || nx > SIZE - 3 || ny < 2 || ny > SIZE - 3) break;
      const next = sample(nx, ny), delta = next.h - old.h, capacity = Math.max(-delta, .015) * speed * water * 3.8;
      const ix = Math.floor(x), iy = Math.floor(y), u = x - ix, v = y - iy, k = iy * stride + ix;
      if (sediment > capacity || delta > 0) {
        const deposit = delta > 0 ? Math.min(delta, sediment) : (sediment - capacity) * .27;
        sediment -= deposit;
        field[k] += deposit * (1 - u) * (1 - v);
        field[k + 1] += deposit * u * (1 - v);
        field[k + stride] += deposit * (1 - u) * v;
        field[k + stride + 1] += deposit * u * v;
      } else {
        const amount = Math.min((capacity - sediment) * .16, Math.max(-delta, 0));
        for (let oz = -1; oz <= 1; oz++) {
          for (let ox = -1; ox <= 1; ox++) {
            const weight = ox === 0 && oz === 0 ? .25 : ox === 0 || oz === 0 ? .125 : .0625;
            field[k + oz * stride + ox] -= amount * weight;
          }
        }
        sediment += amount;
      }
      speed = Math.sqrt(Math.max(.05, speed * speed - delta * .6));
      water *= .978;
      x = nx; y = ny;
    }
  }
}

function flatMaterial(color: number, map: THREE.Texture | null = null, side: THREE.Side = THREE.DoubleSide) {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, side,
    uniforms: { uColor: { value: new THREE.Color(color) }, uMap: { value: map }, uHasMap: { value: map !== null } },
    vertexShader: /* glsl */`
      out vec2 vUv;out vec3 vNormal;out float vDepth;
      void main(){
        vec4 p=vec4(position,1.0);
        #ifdef USE_INSTANCING
          p=instanceMatrix*p;
        #endif
        vec4 viewP=modelViewMatrix*p;
        vUv=uv;vNormal=normalize(normalMatrix*normal);vDepth=-viewP.z;
        gl_Position=projectionMatrix*viewP;
      }`,
    fragmentShader: /* glsl */`
      precision highp float;
      in vec2 vUv;in vec3 vNormal;in float vDepth;
      uniform vec3 uColor;uniform sampler2D uMap;uniform bool uHasMap;
      layout(location=0) out vec4 outColor;
      layout(location=1) out vec4 outNormalDepth;
      void main(){
        vec3 color=uColor;if(uHasMap)color*=texture(uMap,vUv).rgb;
        outColor=vec4(color,1.0);
        outNormalDepth=vec4(normalize(vNormal)*0.5+0.5,vDepth/10000.0);
      }`,
  });
}

type OptionalFeatureKind =
  | 'drop' | 'gap' | 'skinny' | 'logride' | 'skybridge' | 'seesaw' | 'rocksteps' | 'sharkfin'
  | 'stepup' | 'stepdown' | 'rockgarden' | 'rockslab' | 'chute' | 'offcamber' | 'aframe';

interface OptionalFeature {
  trail: BuiltTrail;
  trailIdx: number;
  kind: OptionalFeatureKind;
  frac: number;
  centerS: number;
  coreHalf: number;
  halfSpan: number;
  bSide: 1 | -1;
  bOffset: number;
  hardOnSide: boolean;
  sideOffset: number;
  hasBypass: boolean;
  aHalfW: number;
  height: number;
  lipLen: number;
  gapLen: number;
  landLen: number;
}

interface BuiltTrail {
  id: string;
  name: string;
  difficulty: TrailDifficulty;
  trailIdx: number;
  width: number;
  surfaceBias: SurfaceType;
  length: number;
  count: number;
  ds: number;
  centers: THREE.Vector3[];
  tangents: THREE.Vector3[];
  rights: THREE.Vector3[];
  turns: Float32Array;
  featureHeight: (s: number) => number;
  isGap: (s: number) => boolean;
  optFeatures: OptionalFeature[];
}

export function createWorld(materialFactory: MaterialFactory): World {
  const group = new THREE.Group();
  group.name = 'Eroded sunbreak mountain';
  const random = rng(202602), field = new Float32Array(SIZE * SIZE);
  for (let iz = 0; iz < SIZE; iz++) {
    for (let ix = 0; ix < SIZE; ix++) {
      const x = MIN_X + ix / (SIZE - 1) * DOMAIN, z = MIN_Z + iz / (SIZE - 1) * DOMAIN;
      const n1 = noise(x / 360 + 4.3, z / 360 + 7.1);
      const n2 = noise(x / 145 + 12.7, z / 145 + 3.4);
      const n3 = noise(x / 48 + 1.9, z / 48 + 5.2);
      const ridge = 1 - Math.abs(noise(x / 420 + 9.2, z / 420 + 2.6) * 2 - 1);
      const broad = n1 * 56 + n2 * 24 + n3 * 7 + ridge * 26;

      // Gentle alpine slope descending from Summit Pass (z=0, ~444m) into the River Valley (z=-1700)
      const spineBase = 308 + z * .188;
      // True alpine mountain peaks rising naturally behind and flanking the Summit Saddle
      const peakNorth = 185 * Math.exp(-((x + 30) ** 2 / (2 * 240 ** 2) + (z - 235) ** 2 / (2 * 130 ** 2)));
      const peakWest = 152 * Math.exp(-((x + 380) ** 2 / (2 * 200 ** 2) + (z - 80) ** 2 / (2 * 220 ** 2)));
      const peakEast = 138 * Math.exp(-((x - 390) ** 2 / (2 * 200 ** 2) + (z - 55) ** 2 / (2 * 220 ** 2)));
      // Gradual outer valley ridges tapering smoothly down toward the river valley
      const lowerValleyMask = smooth(-180, -680, z) * (1 - smooth(-1300, -1660, z));
      const flankRidge = Math.pow(Math.max(0, (Math.abs(x) - 340) / 560), 1.35) * 145 * lowerValleyMask;
      const southRim = z < -2090 ? Math.pow((-2090 - z) / 340, 1.35) * 95 : 0;
      const riverFlat = (1 - smooth(95, 290, Math.abs(z + 1740))) * (1 - smooth(1060, 1240, Math.abs(x)));
      const baseCampFlat = (1 - smooth(95, 165, Math.abs(x))) * (1 - smooth(-1810, -1770, z)) * smooth(-2115, -2055, z);
      const raw = Math.max(-18, spineBase + broad + peakNorth + peakWest + peakEast + flankRidge + southRim);
      field[iz * SIZE + ix] = THREE.MathUtils.lerp(raw, 11 + n2 * 4, Math.max(riverFlat * .65, baseCampFlat * .90));
    }
  }
  erode(field);

  function rawHeight(x: number, z: number) {
    const fx = THREE.MathUtils.clamp((x - MIN_X) / DOMAIN * (SIZE - 1), 0, SIZE - 1.001);
    const fz = THREE.MathUtils.clamp((z - MIN_Z) / DOMAIN * (SIZE - 1), 0, SIZE - 1.001);
    const ix = Math.floor(fx), iz = Math.floor(fz), u = fx - ix, v = fz - iz, k = iz * SIZE + ix;
    return THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(field[k], field[k + 1], u),
      THREE.MathUtils.lerp(field[k + SIZE], field[k + SIZE + 1], u),
      v
    );
  }

  // Blueprint feature height curves
  function tabletop(s: number, center: number, lipLen: number, deckLen: number, landLen: number, h: number): number {
    const start = center - deckLen * .5 - lipLen;
    const deckStart = center - deckLen * .5;
    const deckEnd = center + deckLen * .5;
    const end = deckEnd + landLen;
    if (s <= start || s >= end) return 0;
    if (s < deckStart) return Math.pow((s - start) / lipLen, 1.55) * h;
    if (s <= deckEnd) return h;
    return (1 - smooth(deckEnd, end, s)) * h;
  }

  function rollerPack(s: number, start: number, count: number, spacing: number, h: number): number {
    const total = count * spacing;
    if (s <= start || s >= start + total) return 0;
    const phase = ((s - start) / spacing) * Math.PI * 2;
    const env = smooth(start, start + spacing * .5, s) * (1 - smooth(start + total - spacing * .5, start + total, s));
    return (.5 - .5 * Math.cos(phase)) * h * env;
  }

  // Wooden drop profile: approach ramp -> flat elevated platform -> smooth transition drop -> dirt landing
  function dropProfile(s: number, lipS: number, heightGain: number): number {
    if (s < lipS - 18 || s > lipS + 14) return 0;
    if (s < lipS - 5) return smooth(lipS - 18, lipS - 5, s) * heightGain;
    if (s <= lipS) return heightGain;
    const d = s - lipS;
    return heightGain * (1 - smooth(0, 9.5, d));
  }

  // Timber whale-tail booter: curved ascending kicker -> gap -> smooth dirt landing
  function whaleTail(s: number, lipS: number, lipLen: number, landLen: number, h: number): number {
    if (s < lipS - lipLen || s > lipS + landLen) return 0;
    if (s <= lipS) return Math.pow((s - (lipS - lipLen)) / lipLen, 1.65) * h;
    const d = s - lipS;
    if (d < 7.2) return h * (1 - smooth(0, 5.2, d)) + smooth(2.6, 7.2, d) * (h * .76) - .40 * Math.sin((d / 7.2) * Math.PI);
    return (1 - smooth(7.2, landLen, d)) * (h * .76);
  }

  // Elevated bridge / A-frame profile
  function bridgeBump(s: number, center: number, flatHalf: number, rampHalf: number, h: number): number {
    const d = Math.abs(s - center);
    if (d >= rampHalf) return 0;
    if (d <= flatHalf) return h;
    return (1 - smooth(flatHalf, rampHalf, d)) * h;
  }

  // Flat-topped C2 quintic bypass: zero slope & zero curvature snap entering/exiting the main trail for full-speed flow
  function bLineBell(s: number, centerS: number, coreHalf: number, halfSpan: number): number {
    const d = Math.abs(s - centerS);
    if (d >= halfSpan) return 0;
    if (d <= coreHalf) return 1;
    const u = (d - coreHalf) / Math.max(1e-4, halfSpan - coreHalf);
    return 1 - u * u * u * (u * (u * 6 - 15) + 10);
  }

  function logRideProfile(s: number, centerS: number, h: number): number {
    const d = Math.abs(s - centerS);
    if (d >= 11.5) return 0;
    if (d <= 7.0) return h;
    return (1 - smooth(7.0, 11.5, d)) * h;
  }

  function skyBridgeDeckProfile(s: number, centerS: number, h: number): number {
    const d = Math.abs(s - centerS);
    if (d >= 20.5) return 0;
    if (d <= 10.5) return h;
    return (1 - smooth(10.5, 20.5, d)) * h;
  }

  function rockStepsProfile(s: number, centerS: number, h: number): number {
    const local = s - (centerS - 11.0);
    if (local <= 0 || local >= 22.0) return 0;
    const env = smooth(0, 3.2, local) * (1 - smooth(18.8, 22.0, local));
    const stepFrac = (local / 22.0) * 4.0;
    const stair = Math.floor(stepFrac);
    const u = stepFrac - stair;
    // Continuous across integer step boundaries (u=1 matches next step u=0 at 0.42 - stair*0.28).
    const riser = (1 - smooth(.15, .55, u)) * .28 + (1.5 - stair) * .28;
    return (riser * h + .08 * Math.sin(local * 1.9)) * env;
  }

  function canyonGapProfile(s: number, opt: OptionalFeature): number {
    const lipS = opt.centerS - opt.gapLen * .5;
    const landS = lipS + opt.gapLen;
    if (s <= lipS - opt.lipLen || s >= landS + opt.landLen) return 0;
    if (s <= lipS) return Math.pow((s - (lipS - opt.lipLen)) / opt.lipLen, 1.65) * opt.height;
    if (s < landS) {
      const rav = s - lipS;
      const pit = -2.4 * Math.sin((rav / opt.gapLen) * Math.PI);
      const lipDrop = (1 - smooth(0, 7.5, rav)) * opt.height;
      const landRise = smooth(opt.gapLen - 7.5, opt.gapLen, rav) * (opt.height * .66);
      return pit + lipDrop + landRise;
    }
    return (1 - smooth(landS, landS + opt.landLen, s)) * (opt.height * .66);
  }

  function sharkFinProfile(s: number, centerS: number, h: number): number {
    if (s <= centerS - 13 || s >= centerS + 12) return 0;
    if (s <= centerS) return Math.pow((s - (centerS - 13)) / 13, 1.7) * h;
    return (1 - smooth(centerS, centerS + 12, s)) * (h * .85);
  }

  // Step-Up Jump: fast upward curved kicker -> gap trough -> raised elevated landing deck -> smooth down-ramp
  function stepUpProfile(s: number, centerS: number, h: number): number {
    const lipS = centerS - 6.0;
    const landS = centerS + 4.5;
    if (s <= lipS - 11.5 || s >= landS + 15.0) return 0;
    if (s <= lipS) return Math.pow((s - (lipS - 11.5)) / 11.5, 1.65) * (h * .68);
    if (s < landS) {
      const u = (s - lipS) / (landS - lipS);
      return THREE.MathUtils.lerp(h * .68, h, smooth(.18, .92, u)) - .95 * Math.sin(u * Math.PI);
    }
    if (s <= landS + 3.8) return h;
    return (1 - smooth(landS + 3.8, landS + 15.0, s)) * h;
  }

  // Step-Down Jump: long approach onto elevated launch deck -> steep drop gap -> depressed lower transition
  function stepDownProfile(s: number, centerS: number, h: number): number {
    const lipS = centerS - 3.5;
    const landS = centerS + 7.5;
    if (s <= lipS - 14.0 || s >= landS + 12.0) return 0;
    if (s < lipS - 4.0) return smooth(lipS - 14.0, lipS - 4.0, s) * h;
    if (s <= lipS) return h;
    if (s < landS) {
      const u = (s - lipS) / (landS - lipS);
      return (1 - smooth(0, .58, u)) * h - .55 * Math.sin(u * Math.PI);
    }
    return -.32 * (1 - smooth(landS, landS + 12.0, s));
  }

  // Rock Garden: armored rough granite bed with multi-frequency cobble bump relief
  function rockGardenProfile(s: number, lat: number, centerS: number, h: number): number {
    const d = Math.abs(s - centerS);
    if (d >= 12.5) return 0;
    const env = 1 - smooth(8.5, 12.5, d);
    const local = s - centerS;
    const bumps =
      Math.sin(local * 1.45 + lat * 0.95) * 0.48
      + Math.sin(local * 2.75 - lat * 1.65) * 0.32
      + Math.cos(local * 0.92 + lat * 1.35) * 0.28;
    return (0.14 + Math.max(-0.18, bumps) * 0.65) * h * env;
  }

  // Steep Rock Slab Roller: broad smooth granite whaleback crest -> steep fast roll-out transition
  function rockSlabProfile(s: number, centerS: number, h: number): number {
    const local = s - centerS;
    if (local <= -11.0 || local >= 14.5) return 0;
    if (local < -1.5) return smooth(-11.0, -1.5, local) * h;
    if (local <= 2.0) return h * (1 - 0.08 * ((local + 1.5) / 3.5) ** 2);
    return (1 - smooth(2.0, 14.5, local)) * (h * 0.94);
  }

  // Steep Dirt Chute with Catch Berm: excavated narrow steep drop-in trough + tall sculpted catch bank at bottom
  function chuteProfile(s: number, lat: number, centerS: number, h: number, bSide: number): number {
    const local = s - centerS;
    if (local <= -14.0 || local >= 17.0) return 0;
    const absLat = Math.abs(lat);
    // Carved sunken trench with raised dirt sidewalls along the chute run
    let y = 0;
    if (local < 8.5) {
      const longEnv = smooth(-14.0, -7.5, local) * (1 - smooth(3.5, 8.5, local));
      const trough = -(1 - smooth(1.6, 3.3, absLat)) * (h * 0.58);
      const wallBand = smooth(2.0, 3.7, absLat) * (1 - smooth(3.7, 6.2, absLat)) * (h * 0.72);
      y += (trough + wallBand) * longEnv;
    }
    // Sweeping catch berm wall rising diagonally across the chute exit
    if (local > 2.5 && local < 17.0) {
      const bermLong = smooth(2.5, 9.5, local) * (1 - smooth(12.2, 17.0, local));
      const latOut = bSide * lat;
      const bermLat = latOut > -1.2 ? smooth(-1.2, 3.4, latOut) * (1 - smooth(3.4, 6.8, latOut)) : 0;
      y += bermLong * bermLat * (h * 1.15);
    }
    return y;
  }

  // Off-Camber Traverse: cross-sloped side-hill shelf tilted sideways toward the valley edge
  function offCamberProfile(s: number, lat: number, centerS: number, h: number, bSide: number): number {
    const d = Math.abs(s - centerS);
    if (d >= 16.5) return 0;
    const longEnv = 1 - smooth(9.5, 16.5, d);
    const latEnv = 1 - smooth(2.8, 5.2, Math.abs(lat));
    const tilt = THREE.MathUtils.clamp((lat * -bSide) / 3.0, -1, 1);
    return tilt * h * longEnv * latEnv;
  }

  // Wooden A-Frame Bridge: steep climb -> flat elevated crest deck -> steep descent
  function aFrameProfile(s: number, centerS: number, h: number): number {
    const d = Math.abs(s - centerS);
    if (d >= 11.5) return 0;
    if (d <= 2.4) return h;
    return (1 - smooth(2.4, 11.5, d)) * h;
  }

  // Dedicated Komorebi Skills Park zone (terraced east meadow bench at x=330, z=-1520)
  const PARK_X = 330;
  const PARK_Z = -1520;
  const parkBaseY = rawHeight(PARK_X, PARK_Z);
  const parkBenchY = (z: number) => parkBaseY + (z - PARK_Z) * .032;
  const PUMP_X = 292, PUMP_Z = -1500, PUMP_HALF_S = 24, PUMP_R = 16;
  const DROP_LANES = [
    { x: 350, h: 1.05, label: 'GREEN', color: 0x589b6e },
    { x: 358, h: 2.05, label: 'BLUE', color: 0x4b87a8 },
    { x: 366, h: 3.35, label: 'BLACK', color: 0xe97843 },
  ];
  const DROP_LIP_Z = -1472;

  function skillsParkSurfaceHeight(x: number, z: number): number {
    let offset = 0;

    // Zone A: Oval Pump Track (banked berms on North/South turns + rhythm rollers on straights)
    const ox = x - PUMP_X;
    const oz = z - PUMP_Z;
    const cz = THREE.MathUtils.clamp(oz, -PUMP_HALF_S, PUMP_HALF_S);
    const radial = Math.hypot(ox, oz - cz);
    const dTrack = Math.abs(radial - PUMP_R);
    if (dTrack < 6.5) {
      const turnBlend = smooth(PUMP_HALF_S - 6, PUMP_HALF_S + 2, Math.abs(oz));
      const berm = turnBlend * smooth(PUMP_R - 1.4, PUMP_R + 3.2, radial) * (1 - smooth(PUMP_R + 3.2, PUMP_R + 6.4, radial)) * 1.45;
      const straightBlend = 1 - smooth(PUMP_HALF_S - 8, PUMP_HALF_S - 1, Math.abs(oz));
      const rollers = (.5 - .5 * Math.cos(((oz + PUMP_HALF_S) / 8.0) * Math.PI * 2)) * .74
        * straightBlend * (1 - smooth(2.0, 4.6, dTrack));
      offset += berm + rollers;
    }

    // Zone B: 3-Tier Progressive Wooden Drops (z=-1448 -> -1472 lip -> dirt transition landing)
    if (x > 346 && x < 370 && z <= -1446 && z >= -1496) {
      let laneH = 0;
      for (const lane of DROP_LANES) {
        const wMask = 1 - smooth(2.1, 3.2, Math.abs(x - lane.x));
        if (wMask > 0) laneH = Math.max(laneH, lane.h * wMask);
      }
      if (z >= DROP_LIP_Z) {
        // Approach ramp rising toward -Z lip
        const ramp = z > -1465 ? 1 - smooth(-1465, -1448, z) : 1;
        offset += laneH * ramp;
      } else {
        // Shared wide sculpted dirt transition landing mound
        const d = DROP_LIP_Z - z;
        const landW = 1 - smooth(8.5, 12.2, Math.abs(x - 358));
        if (d < 3.8) offset += -1.3 * Math.sin((d / 3.8) * Math.PI) * landW;
        else if (d < 19) offset += (1 - smooth(4.5, 19, d)) * 1.45 * landW;
      }
    }

    // Zone C1: Timber A-Frame Ramp (x=377, z=-1514..-1534)
    if (Math.abs(x - 377) < 2.2 && z <= -1514 && z >= -1534) {
      const wMask = 1 - smooth(1.5, 2.2, Math.abs(x - 377));
      const dMid = Math.abs(z + 1524);
      const profile = dMid < 1.8 ? 1 : 1 - smooth(1.8, 10, dMid);
      offset += 1.85 * profile * wMask;
    }

    // Zone C2: Elevated Cedar Skinny Balance Beam (x=377, z=-1542..-1562)
    if (Math.abs(x - 377) < 1.15 && z <= -1542 && z >= -1562) {
      const wMask = 1 - smooth(.82, 1.15, Math.abs(x - 377));
      const dMid = Math.abs(z + 1552);
      const profile = dMid < 7.5 ? 1 : 1 - smooth(7.5, 10, dMid);
      offset += .65 * profile * wMask;
    }

    // Zone D: 3-Pack Progression Tabletops (x=256, z=-1536..-1610)
    if (Math.abs(x - 256) < 4.5 && z <= -1534 && z >= -1612) {
      const wMask = 1 - smooth(2.8, 4.5, Math.abs(x - 256));
      const s = -1534 - z;
      let jumpH = 0;
      jumpH += tabletop(s, 12, 6, 4.5, 7, 1.55);
      jumpH += tabletop(s, 34, 8, 6.0, 9, 2.45);
      jumpH += tabletop(s, 58, 10, 7.5, 11, 3.45);
      offset += jumpH * wMask;
    }

    // Zone E1: Technical Rock Skills Pit (x=326, z=-1556..-1580)
    if (Math.abs(x - 326) < 5.5 && z <= -1556 && z >= -1580) {
      const env = (1 - smooth(3.5, 5.5, Math.abs(x - 326))) * (1 - smooth(9, 12, Math.abs(z + 1568)));
      offset += (.18 + .13 * Math.sin(x * 1.8 + z * 1.4) * Math.cos(z * 2.0 - x * 1.2)) * env;
    }

    // Zone E2: Skills Park Curved Timber Wallride (steep ~52° riding face x=391.2..394.8, smooth outer back-slope to 401.5)
    if (x >= 390.8 && x <= 401.8 && z <= -1521 && z >= -1579) {
      const zEnv = 1 - smooth(22, 28, Math.abs(z + 1550));
      const prof = x <= 394.8
        ? THREE.MathUtils.clamp((x - 391.2) / 3.6, 0, 1)
        : 1 - smooth(394.8, 401.5, x);
      offset += prof * zEnv * 4.6;
    }

    return parkBenchY(z) + offset;
  }

  // ==================== KOMOREBI BASE CAMP (PUMP TRACK & DIRT JUMP ARENA) ====================
  const BASE_X = 0;
  const BASE_Z = -1930;
  const baseCampBenchY = (z: number) => 12.2 + (z + 1800) * .018;

  interface PumpLoop {
    closed: boolean;
    width: number;
    length: number;
    count: number;
    ds: number;
    centers: THREE.Vector3[];
    tangents: THREE.Vector3[];
    rights: THREE.Vector3[];
    turns: Float32Array;
    rollerAmp: number;
    rollerPitch: number;
    bermHeight: number;
  }

  function createPumpLoop(
    coords: Array<[number, number]>,
    closed: boolean,
    width: number,
    rollerAmp: number,
    rollerPitch: number,
    bermHeight: number
  ): PumpLoop {
    const pts = coords.map(([cx, cz]) => new THREE.Vector3(cx, baseCampBenchY(cz), cz));
    const curve = new THREE.CatmullRomCurve3(pts, closed, 'catmullrom', .42);
    curve.arcLengthDivisions = 1600;
    const length = curve.getLength();
    const count = Math.max(36, Math.ceil(length / .85));
    const ds = length / count;
    const centers: THREE.Vector3[] = [], tangents: THREE.Vector3[] = [], rights: THREE.Vector3[] = [];
    for (let i = 0; i <= count; i++) {
      const u = i === count && closed ? 0 : i / count;
      const p = curve.getPointAt(u);
      const t = curve.getTangentAt(u);
      const r = new THREE.Vector3(-t.z, 0, t.x).normalize();
      centers.push(p);
      tangents.push(t);
      rights.push(r);
    }
    const turns = new Float32Array(count + 1);
    for (let i = 0; i <= count; i++) {
      const k0 = closed ? (i - 8 + count) % count : Math.max(0, i - 8);
      const k1 = closed ? (i + 8) % count : Math.min(count, i + 8);
      const span = closed ? 16 : Math.max(1, k1 - k0);
      const t0 = tangents[k0], t1 = tangents[k1], r0 = rights[k0];
      void t0;
      turns[i] = (t1.x * r0.x + t1.z * r0.z) * (18 / span);
    }
    const effectiveRollerPitch = closed ? length / Math.max(1, Math.round(length / rollerPitch)) : rollerPitch;
    return { closed, width, length, count, ds, centers, tangents, rights, turns, rollerAmp, rollerPitch: effectiveRollerPitch, bermHeight };
  }

  // Outer perimeter black asphalt pump track (wide sweeping S-turns & big south/north berms)
  const outerPumpLoop = createPumpLoop([
    [-36, -1820], [0, -1816], [36, -1820], [70, -1836], [88, -1868], [76, -1910],
    [92, -1954], [78, -1998], [48, -2028], [0, -2038], [-50, -2026],
    [-86, -1998], [-98, -1956], [-78, -1914], [-96, -1870], [-76, -1834],
  ], true, 5.0, .44, 11.5, 2.55);

  // Inner meandering black asphalt pump track hugging the central dirt jump bowl
  const innerPumpLoop = createPumpLoop([
    [-32, -1832], [0, -1830], [32, -1832], [54, -1848], [64, -1884], [54, -1922],
    [66, -1962], [52, -1998], [20, -2016], [-22, -2014], [-54, -1990],
    [-66, -1952], [-50, -1914], [-66, -1874], [-54, -1842],
  ], true, 4.6, .40, 10.5, 2.15);

  // Smooth west crossover linking outer & inner black asphalt pump loops beside the gazebo
  const westCrossSouth = createPumpLoop([
    [-78, -1914], [-72, -1934], [-66, -1952],
  ], false, 4.2, .16, 10.0, .65);

  const basePumpLoops = [outerPumpLoop, innerPumpLoop, westCrossSouth];

  const _pumpHit = { seg: 0, t: 0, distSq: Infinity, px: 0, pz: 0 };
  function nearestPumpPoint(loop: PumpLoop, x: number, z: number) {
    const n = loop.count;
    let bestI = 0, bestNodeD = Infinity;
    for (let i = 0; i < n; i += 3) {
      const p = loop.centers[i];
      const d = (x - p.x) ** 2 + (z - p.z) ** 2;
      if (d < bestNodeD) { bestNodeD = d; bestI = i; }
    }
    let bestSeg = 0, bestT = 0, bestD = Infinity, bestPx = 0, bestPz = 0;
    for (let off = -4; off <= 4; off++) {
      const seg = loop.closed
        ? ((bestI + off) % n + n) % n
        : THREE.MathUtils.clamp(bestI + off, 0, n - 1);
      const a = loop.centers[seg], b = loop.centers[seg + 1];
      const sx = b.x - a.x, sz = b.z - a.z;
      const denom = sx * sx + sz * sz;
      const t = denom > 1e-6 ? THREE.MathUtils.clamp(((x - a.x) * sx + (z - a.z) * sz) / denom, 0, 1) : 0;
      const px = a.x + sx * t, pz = a.z + sz * t;
      const d = (x - px) ** 2 + (z - pz) ** 2;
      if (d < bestD) { bestD = d; bestSeg = seg; bestT = t; bestPx = px; bestPz = pz; }
    }
    _pumpHit.seg = bestSeg;
    _pumpHit.t = bestT;
    _pumpHit.distSq = bestD;
    _pumpHit.px = bestPx;
    _pumpHit.pz = bestPz;
    return _pumpHit;
  }

  function evalSinglePumpOffset(loop: PumpLoop, seg: number, t: number, px: number, pz: number, x: number, z: number): number {
    const rA = loop.rights[seg], rB = loop.rights[seg + 1];
    let rx = THREE.MathUtils.lerp(rA.x, rB.x, t);
    let rz = THREE.MathUtils.lerp(rA.z, rB.z, t);
    const rLen = Math.hypot(rx, rz) || 1;
    rx /= rLen; rz /= rLen;

    const along = (seg + t) * loop.ds;
    const signedLat = (x - px) * rx + (z - pz) * rz;
    const turn = THREE.MathUtils.lerp(loop.turns[seg], loop.turns[seg + 1], t);
    const absTurn = Math.abs(turn);

    // Keep the north river-bridge entry corridor flat & smooth at |x| < 14, z > -1835
    const entryFlat = 1 - (1 - smooth(7, 15, Math.abs(x))) * smooth(-1836, -1824, z);
    // Smooth continuous pump rollers along straightaways / gentle sweeps
    const turnDamp = 1 - smooth(.14, .42, absTurn);
    const phase = (along / loop.rollerPitch) * Math.PI * 2;
    const halfW = loop.width * .5;
    const latMask = 1 - smooth(halfW + .2, halfW + 3.4, Math.abs(signedLat));
    const endFade = loop.closed ? 1 : smooth(0, 6, along) * smooth(0, 6, loop.length - along);
    const roller = (.5 - .5 * Math.cos(phase)) * loop.rollerAmp * turnDamp * latMask * entryFlat * endFade;

    // Concave banked black asphalt berm + tan dirt shoulder backing on turns
    let berm = 0;
    if (absTurn > .09) {
      const latOut = -Math.sign(turn) * signedLat;
      const crest = halfW + 1.2;
      if (latOut > -.8 && latOut < crest + 5.8) {
        const turnMag = Math.pow(smooth(.09, .52, absTurn), .8);
        const prof = latOut <= crest
          ? Math.pow(THREE.MathUtils.clamp((latOut + .8) / (crest + .8), 0, 1), 1.65)
          : 1 - smooth(crest, crest + 5.8, latOut);
        berm = prof * turnMag * loop.bermHeight * entryFlat * endFade;
      }
    }
    return roller + berm;
  }

  function dirtDouble(s: number, lipS: number, lipLen: number, gapLen: number, landLen: number, h: number): number {
    const lipStart = lipS - lipLen;
    const landPeak = lipS + gapLen;
    const end = landPeak + landLen;
    if (s <= lipStart || s >= end) return 0;
    if (s <= lipS) return Math.pow((s - lipStart) / lipLen, 1.65) * h;
    const d = s - lipS;
    if (d < gapLen) {
      const dropLip = (1 - smooth(0, 1.8, d)) * h;
      const trough = -Math.sin((d / gapLen) * Math.PI) * .95;
      const climbLand = smooth(gapLen * .42, gapLen, d) * (h * .88);
      return Math.max(dropLip + trough, climbLand + trough * (1 - smooth(gapLen * .45, gapLen, d)));
    }
    return (1 - smooth(landPeak, end, s)) * (h * .88);
  }

  function baseCampSurfaceHeight(x: number, z: number): number {
    let offset = 0;

    // 1) Black Asphalt Pump Track Loops (continuous C1 blending where crossover meets)
    let pumpWeightSum = 0;
    let pumpOffsetSum = 0;
    for (let li = 0; li < basePumpLoops.length; li++) {
      const loop = basePumpLoops[li];
      const hit = nearestPumpPoint(loop, x, z);
      const dist = Math.sqrt(hit.distSq);
      const halfW = loop.width * .5;
      if (dist < halfW + 7.2) {
        const w = 1 - smooth(halfW + .6, halfW + 7.2, dist);
        const off = evalSinglePumpOffset(loop, hit.seg, hit.t, hit.px, hit.pz, x, z);
        pumpOffsetSum += off * w;
        pumpWeightSum += w;
      }
    }
    if (pumpWeightSum > 0) {
      const blendMask = Math.min(1, pumpWeightSum);
      offset += (pumpOffsetSum / pumpWeightSum) * blendMask;
    }

    // 2) Central Tan Dirt Jump Complex (x in [-44..+44], z in [-1835..-2004])
    if (x > -45 && x < 46 && z < -1834 && z > -2006) {
      // North dirt roll-in mound (peak +3.6m at z=-1846)
      if (z > -1860 && Math.abs(x - 2) < 38) {
        const wMound = 1 - smooth(24, 38, Math.abs(x - 2));
        const zRise = z > -1846 ? smooth(-1835, -1846, z) : 1 - smooth(-1846, -1859, z);
        offset = Math.max(offset, 3.6 * zRise * wMound);
      }

      const s = -1856 - z;
      if (s > 0 && s < 126) {
        // Line 1 (x = -22): Pro Doubles & Big Slopestyle Tabletops
        if (Math.abs(x + 22) < 7.2) {
          const w1 = 1 - smooth(4.5, 7.2, Math.abs(x + 22));
          const j1 =
            tabletop(s, 16, 8, 5, 10, 2.4)
            + dirtDouble(s, 42, 10, 6.5, 11, 3.2)
            + dirtDouble(s, 74, 11, 7.0, 12, 3.8)
            + tabletop(s, 106, 11, 6, 12, 3.3);
          offset += j1 * w1;
        }
        // Line 2 (x = +2): Main Flow Dirt Tabletops
        if (Math.abs(x - 2) < 7.4) {
          const w2 = 1 - smooth(4.6, 7.4, Math.abs(x - 2));
          const j2 =
            tabletop(s, 15, 8, 5, 9, 1.9)
            + tabletop(s, 42, 9, 6, 10, 2.6)
            + tabletop(s, 72, 10, 6.5, 11, 3.1)
            + tabletop(s, 103, 9, 6, 11, 2.7);
          offset += j2 * w2;
        }
        // Line 3 (x = +26): Progression Rollers, Hip & Timber Trick Kicker
        if (Math.abs(x - 26) < 7.0) {
          const w3 = 1 - smooth(4.3, 7.0, Math.abs(x - 26));
          const j3 =
            rollerPack(s, 5, 3, 12, 1.15)
            + tabletop(s, 56, 8, 5, 9, 1.8)
            + tabletop(s, 82, 9, 5, 10, 2.3)
            + whaleTail(s, 110, 10, 13, 2.7);
          offset += j3 * w3;
        }
      }

      // Sculpted dirt bowl side rims flanking the jump lines
      const sideRim = smooth(34, 40, Math.abs(x - 1)) * (1 - smooth(40, 45, Math.abs(x - 1)))
        * smooth(-1856, -1870, z) * (1 - smooth(-1978, -1992, z));
      offset += sideRim * 1.15;

      // South horseshoe dirt catch berm bowl (z = -1974..-2004)
      if (z < -1972) {
        const bowlX = THREE.MathUtils.clamp(x - 1, -14, 14);
        const bowlDist = Math.hypot((x - 1) - bowlX, z + 1974);
        const bermBand = smooth(15, 24, bowlDist) * (1 - smooth(24, 31, bowlDist));
        offset += bermBand * 2.85 * (1 - smooth(-1978, -1970, z));
      }
    }

    return baseCampBenchY(z) + offset;
  }

  const trails: BuiltTrail[] = [];
  const trailBucket = 56;
  const trailGrid = new Map<string, Array<{ trailIdx: number; sampleIdx: number }>>();

  function registerTrail(
    id: string,
    name: string,
    difficulty: TrailDifficulty,
    width: number,
    surfaceBias: SurfaceType,
    pts: THREE.Vector3[],
    featureHeight: (s: number, len: number) => number,
    isGap: (s: number, len: number) => boolean
  ): BuiltTrail {
    const nPts = pts.length;
    if (nPts >= 6 && pts[nPts - 3].y <= 12.5 && pts[nPts - 1].y <= 12.5 && Math.abs(pts[nPts - 1].z - (-1798)) < 30) {
      const tailPin = nPts - 3;
      const clampTail = (maxGrade: number) => {
        for (let i = tailPin; i > 1; i--) {
          const horiz = Math.max(1, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
          const maxBackY = pts[i].y + horiz * maxGrade;
          if (pts[i - 1].y > maxBackY) pts[i - 1].y = maxBackY;
        }
      };
      clampTail(0.36);
      for (let pass = 0; pass < 4; pass++) {
        const tmp = pts.map(p => p.y);
        for (let i = 1; i < tailPin; i++) {
          tmp[i] = pts[i - 1].y * .26 + pts[i].y * .48 + pts[i + 1].y * .26;
        }
        for (let i = 1; i < tailPin; i++) pts[i].y = tmp[i];
      }
      clampTail(0.38);
    }
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    curve.arcLengthDivisions = 1800;
    const length = curve.getLength();
    const count = Math.ceil(length / 2.2);
    const ds = length / count;
    const centers: THREE.Vector3[] = [], tangents: THREE.Vector3[] = [], rights: THREE.Vector3[] = [];
    const trailIdx = trails.length;

    for (let i = 0; i <= count; i++) {
      const p = curve.getPointAt(i / count);
      const t = curve.getTangentAt(i / count);
      const r = new THREE.Vector3(-t.z, 0, t.x).normalize();
      centers.push(p); tangents.push(t); rights.push(r);
      const key = `${Math.floor(p.x / trailBucket)},${Math.floor(p.z / trailBucket)}`;
      let cell = trailGrid.get(key);
      if (!cell) { cell = []; trailGrid.set(key, cell); }
      cell.push({ trailIdx, sampleIdx: i });
    }
    const rawTurns = new Float32Array(count + 1);
    for (let i = 0; i <= count; i++) {
      const k0 = Math.max(0, i - 10);
      const k1 = Math.min(count, i + 10);
      if (k1 > k0) {
        const t1 = tangents[k1], r0 = rights[k0];
        rawTurns[i] = (t1.x * r0.x + t1.z * r0.z) * (20 / (k1 - k0));
      }
    }
    const turns = new Float32Array(rawTurns);
    const tmpTurns = new Float32Array(count + 1);
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 0; i <= count; i++) {
        const prev = turns[Math.max(0, i - 2)];
        const next = turns[Math.min(count, i + 2)];
        tmpTurns[i] = prev * .25 + turns[i] * .50 + next * .25;
      }
      turns.set(tmpTurns);
    }
    const built: BuiltTrail = {
      id, name, difficulty, trailIdx, width, surfaceBias, length, count, ds, centers, tangents, rights, turns,
      featureHeight: (s) => featureHeight(s, length),
      isGap: (s) => isGap(s, length),
      optFeatures: [],
    };
    trails.push(built);
    return built;
  }

  function finalizeTrailHeights(pts: THREE.Vector3[], pinned: number[], downhillMinDrop = 0, maxGrade = 0.42): THREE.Vector3[] {
    const pinSet = new Set(pinned);
    if (downhillMinDrop > 0) {
      for (let i = 1; i < pts.length; i++) {
        if (pinSet.has(i)) continue;
        const dist = Math.max(1, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
        pts[i].y = Math.min(pts[i].y, pts[i - 1].y - downhillMinDrop);
        pts[i].y = Math.max(pts[i].y, pts[i - 1].y - dist * maxGrade);
      }
      for (let i = pts.length - 1; i > 0; i--) {
        if (pinSet.has(i - 1)) continue;
        const dist = Math.max(1, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
        pts[i - 1].y = Math.min(pts[i - 1].y, pts[i].y + dist * maxGrade);
      }
    }
    for (let pass = 0; pass < 6; pass++) {
      const nextY = pts.map(p => p.y);
      for (let i = 1; i < pts.length - 1; i++) {
        if (pinSet.has(i)) continue;
        nextY[i] = pts[i - 1].y * .26 + pts[i].y * .48 + pts[i + 1].y * .26;
      }
      for (let i = 1; i < pts.length - 1; i++) {
        if (!pinSet.has(i)) pts[i].y = nextY[i];
      }
    }
    if (downhillMinDrop > 0) {
      for (let i = 1; i < pts.length; i++) {
        if (pinSet.has(i)) continue;
        const dist = Math.max(1, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
        pts[i].y = Math.min(pts[i].y, pts[i - 1].y - Math.min(downhillMinDrop, dist * 0.08));
        pts[i].y = Math.max(pts[i].y, pts[i - 1].y - dist * maxGrade);
      }
    }
    return pts;
  }

  // Trail 0: SUNBREAK RIDGE (Main Spine — Step-Down, Rock Slab, Optional Cedar Skinny, Wallrides, Rock Garden, Sky Table, Rollers, Optional Drop, Optional Divide Gap, Twin Step-Ups, River Finish)
  const mainControls = [
    [0, 0], [6, -48], [-27, -102], [4, -165], [63, -225], [88, -300], [-17, -373], [-90, -432], [-96, -498],
    [-15, -552], [72, -605], [96, -668], [42, -732], [-42, -792], [-78, -854], [-40, -920], [44, -990],
    [64, -1062], [22, -1138], [-46, -1216], [-92, -1285], [-60, -1380], [10, -1475], [20, -1575],
    [0, -1655], [0, -1695], [0, -1740], [0, -1798],
  ];
  const mainPts = mainControls.map(([x, z]) => new THREE.Vector3(x, rawHeight(x, z), z));
  const mainValleyIdx = mainPts.length - 3; // [0, -1695], [0, -1740], [0, -1798]
  mainPts[0].y = Math.max(436, rawHeight(0, 0));
  mainPts[mainValleyIdx].y = 12.25;
  mainPts[mainValleyIdx + 1].y = 12.2;
  mainPts[mainValleyIdx + 2].y = 12.2;
  finalizeTrailHeights(mainPts, [0, mainValleyIdx, mainValleyIdx + 1, mainValleyIdx + 2], 3.2, 0.36);
  const mainBaseTrail = registerTrail(
    'main', 'SUNBREAK RIDGE', 'black', 7.6, 'dirt', mainPts,
    (s, len) => {
      let h = 0;
      // Sky Table big-air tabletop at frac 0.415 (smooth ramp, deck, and dirt landing)
      h += tabletop(s, len * .415 + 3, 14, 5, 13, 3.8);
      // Upper Summit Step-Down Double at frac 0.068
      h += tabletop(s, len * .068, 10, 6, 11, 2.3);
      // Rock slab approach & roll around s = 0.135 * len
      h += tabletop(s, len * .135, 9, 8, 12, 1.8);
      // Signature Timber Whale-Tail Booter at frac 0.158
      h += whaleTail(s, len * .158, 13, 14, 2.7);
      // Mid-Mountain 4-Pack Rhythm Rollers at frac 0.470
      h += rollerPack(s, len * .470, 4, 18, 1.9);
      // Lower Canyon Twin Step-Up Tabletops at frac 0.79 & 0.825
      h += tabletop(s, len * .79, 11, 7, 11, 2.8);
      h += tabletop(s, len * .825, 11, 8, 12, 3.4);
      return h;
    },
    () => false
  );

  function drapedPoints(coords: Array<[number, number]>): THREE.Vector3[] {
    const pts = coords.map(([x, z]) => new THREE.Vector3(x, rawHeight(x, z), z));
    return finalizeTrailHeights(pts, [0, pts.length - 1], 0, 0.44);
  }

  // Trail 1: CEDAR SWITCHBACKS (West Flank — Blue Flow & North-Shore Bridges + Optional Side Gap)
  const westCoords: Array<[number, number]> = [
    [-17, -373], [-110, -415], [-210, -475], [-295, -565], [-225, -695], [-335, -830],
    [-245, -975], [-290, -1085], [-245, -1235], [-150, -1385], [-165, -1515], [-128, -1625],
    [-125, -1695], [-125, -1740], [-125, -1798],
  ];
  const westPts = drapedPoints(westCoords);
  westPts[0].y = mainPts[6].y;
  westPts[westPts.length - 3].y = 12.25;
  westPts[westPts.length - 2].y = 12.2;
  westPts[westPts.length - 1].y = 12.2;
  const westTrail = registerTrail(
    'west', 'CEDAR SWITCHBACKS', 'blue', 6.2, 'dirt', westPts,
    (s, len) => {
      let h = 0;
      h += tabletop(s, len * .14, 13, 8, 13, 3.3);
      h += tabletop(s, len * .21, 9, 7, 11, 1.7);
      h += tabletop(s, len * .26, 10, 6, 12, 2.6);
      h += bridgeBump(s, len * .415, 6.0, 11, 1.15);
      h += bridgeBump(s, len * .51, 6.0, 14, 1.6);
      h += rollerPack(s, len * .68, 4, 20, 2.0);
      h += tabletop(s, len * .855, 10, 5, 11, 2.8);
      return h;
    },
    () => false
  );

  // Trail 2: KOMOREBI JUMP LINE (East Bowl — Black Big-Air Jumps & Dual Canyon Gaps)
  const eastCoords: Array<[number, number]> = [
    [63, -225], [145, -330], [225, -455], [270, -585], [255, -720], [275, -860],
    [315, -1015], [235, -1180], [175, -1355], [138, -1510], [125, -1625],
    [125, -1695], [125, -1740], [125, -1798],
  ];
  const eastPts = drapedPoints(eastCoords);
  eastPts[0].y = mainPts[4].y;
  eastPts[eastPts.length - 3].y = 12.25;
  eastPts[eastPts.length - 2].y = 12.2;
  eastPts[eastPts.length - 1].y = 12.2;
  const eastTrail = registerTrail(
    'east', 'KOMOREBI JUMP LINE', 'black', 7.2, 'dirt', eastPts,
    (s, len) => {
      let h = 0;
      h += whaleTail(s, len * .13, 13, 14, 3.2);
      h += tabletop(s, len * .195, 9, 7, 11, 1.7);
      h += tabletop(s, len * .26, 12, 7, 13, 3.1);
      h += tabletop(s, len * .335, 12, 8, 13, 3.7);
      h += tabletop(s, len * .485, 12, 8, 13, 3.5);
      h += rollerPack(s, len * .53, 4, 18, 2.2);
      h += tabletop(s, len * .76, 14, 8, 14, 4.2);
      return h;
    },
    () => false
  );

  // Trail 3: VALLEY TRAVERSE (Green Flow Cross-Mountain Connector + Side Seesaw & Skinny)
  const crossCoords: Array<[number, number]> = [
    [-245, -975], [-180, -1050], [-80, -1100], [22, -1138], [115, -1205], [175, -1255], [195, -1308], [175, -1355],
  ];
  const crossPts = drapedPoints(crossCoords);
  crossPts[0].y = westPts[6].y;
  crossPts[3].y = mainPts[18].y;
  crossPts[crossPts.length - 1].y = eastPts[8].y;
  const crossTrail = registerTrail(
    'cross', 'VALLEY TRAVERSE', 'green', 5.2, 'dirt', crossPts,
    (s, len) =>
      rollerPack(s, len * .18, 3, 18, 1.3)
      + rollerPack(s, len * .62, 3, 18, 1.45)
      + bridgeBump(s, len * .86, 1.8, 9.5, 1.85),
    () => false
  );

  // Trail 4: RIVERSIDE SINGLETRACK (Green North-Bank Collector + Side Log & Seesaw Hits)
  const bridgeXs = [-1020, -805, -585, -475, -360, -245, -125, -65, 0, 65, 125, 245, 445, 515, 585, 805, 1020];
  const riverCoords: Array<[number, number]> = [
    [-1065, -1668],
    ...bridgeXs.map(bx => [bx, -1695] as [number, number]),
    [1065, -1668],
  ];
  const riverPts = riverCoords.map(([x, z], idx) =>
    new THREE.Vector3(x, idx >= 1 && idx <= riverCoords.length - 2 ? 12.25 : 13.0, z)
  );
  const riverTrail = registerTrail(
    'river', 'RIVERSIDE SINGLETRACK', 'green', 5.0, 'dirt', riverPts,
    (s, len) =>
      rollerPack(s, len * .06, 4, 18, 1.2)
      + tabletop(s, len * .16, 7, 4, 8, 1.6)
      + tabletop(s, len * .227, 7, 4, 8, 1.8)
      + rollerPack(s, len * .33, 4, 18, 1.25)
      + tabletop(s, len * .44, 7, 4, 8, 1.7)
      + bridgeBump(s, len * .538, 6.0, 9.5, .45)
      + tabletop(s, len * .602, 7, 4, 8, 1.7)
      + tabletop(s, len * .625, 7, 4.5, 8, 1.9)
      + rollerPack(s, len * .69, 4, 18, 1.3)
      + tabletop(s, len * .80, 7, 4.5, 8, 1.8)
      + tabletop(s, len * .906, 7, 4.5, 8, 1.9),
    () => false
  );

  // Trail 5: SKILLS PARK ACCESS (Green Access Flow into Komorebi Skills Park)
  const parkCoords: Array<[number, number]> = [
    [235, -1180], [235, -1275], [285, -1360], [330, -1425], [330, -1520], [330, -1615],
    [292, -1660], [245, -1695], [245, -1740], [245, -1798],
  ];
  const parkPts = drapedPoints(parkCoords);
  parkPts[0].y = eastPts[7].y;
  parkPts[3].y = parkBenchY(-1425);
  parkPts[4].y = parkBenchY(-1520);
  parkPts[5].y = parkBenchY(-1615);
  parkPts[7].y = 12.25;
  parkPts[8].y = 12.2;
  parkPts[9].y = 12.2;
  const skillsAccessTrail = registerTrail(
    'skillspark', 'KOMOREBI SKILLS PARK', 'green', 5.8, 'dirt', parkPts,
    (s, len) =>
      rollerPack(s, len * .10, 3, 18, 1.3)
      + tabletop(s, len * .23, 8, 5, 9, 1.8),
    () => false
  );

  // Trail 6: ALPINE CREST FLOW (Green Upper Shoulder Flow + Side Skinny)
  const alpineCoords: Array<[number, number]> = [
    [-27, -102], [-58, -150], [-128, -205], [-215, -275], [-280, -355], [-312, -445], [-308, -510], [-295, -565],
  ];
  const alpinePts = drapedPoints(alpineCoords);
  alpinePts[0].y = mainPts[2].y;
  alpinePts[alpinePts.length - 1].y = westPts[3].y;
  finalizeTrailHeights(alpinePts, [0, alpinePts.length - 1], 1.5, 0.38);
  const alpineTrail = registerTrail(
    'alpine', 'ALPINE CREST FLOW', 'green', 6.4, 'dirt', alpinePts,
    (s, len) =>
      rollerPack(s, len * .18, 4, 18, 1.45)
      + tabletop(s, len * .42, 10, 6, 11, 2.2)
      + tabletop(s, len * .64, 9, 6, 10, 1.55)
      + rollerPack(s, len * .76, 3, 16, 1.3),
    () => false
  );

  // Trail 7: SHADOW PINE SINGLETRACK (Pro Double-Black Tech Woods — Dual Gaps, Rock Steps, Drop, Log, Skinnies)
  const shadowCoords: Array<[number, number]> = [
    [-295, -565], [-405, -660], [-495, -790], [-460, -940], [-520, -1100], [-465, -1260],
    [-380, -1420], [-305, -1535], [-252, -1630], [-245, -1695], [-245, -1740], [-245, -1798],
  ];
  const shadowPts = drapedPoints(shadowCoords);
  shadowPts[0].y = westPts[3].y;
  shadowPts[shadowPts.length - 3].y = 12.25;
  shadowPts[shadowPts.length - 2].y = 12.2;
  shadowPts[shadowPts.length - 1].y = 12.2;
  finalizeTrailHeights(shadowPts, [0, shadowPts.length - 3, shadowPts.length - 2, shadowPts.length - 1], 1.5, 0.40);
  const shadowTrail = registerTrail(
    'shadow', 'SHADOW PINE SINGLETRACK', 'pro', 4.8, 'dirt', shadowPts,
    (s, len) =>
      tabletop(s, len * .755, 10, 6, 10, 2.6)
      + tabletop(s, len * .82, 10, 6, 11, 3.0),
    () => false
  );

  // Trail 8: SUNRISE GLADE DH (Pro Double-Black Big-Air — Dual Canyon Gaps, Whale-Tail, Sky-Bridge, Drop)
  const sunriseCoords: Array<[number, number]> = [
    [145, -330], [235, -385], [370, -475], [485, -615], [455, -785], [520, -955],
    [475, -1135], [405, -1265], [342, -1365], [330, -1425],
  ];
  const sunrisePts = drapedPoints(sunriseCoords);
  sunrisePts[0].y = eastPts[1].y;
  sunrisePts[sunrisePts.length - 1].y = parkBenchY(-1425);
  finalizeTrailHeights(sunrisePts, [0, sunrisePts.length - 1], 1.5, 0.38);
  const sunriseTrail = registerTrail(
    'sunrise', 'SUNRISE GLADE DH', 'pro', 6.4, 'dirt', sunrisePts,
    (s, len) =>
      whaleTail(s, len * .16, 13, 14, 3.3)
      + tabletop(s, len * .27, 11, 7, 12, 3.1)
      + tabletop(s, len * .34, 12, 8, 13, 3.7)
      + tabletop(s, len * .41, 13, 8, 13, 4.1)
      + tabletop(s, len * .55, 9, 7, 11, 1.7)
      + rollerPack(s, len * .87, 4, 18, 2.0),
    () => false
  );

  // Trail 9: UPPER TIMBER TRAVERSE (Blue Cross-Mountain Connector + Side Drop)
  const upperCrossCoords: Array<[number, number]> = [
    [-295, -565], [-228, -640], [-120, -685], [42, -732], [175, -805], [255, -895], [300, -975], [315, -1015],
  ];
  const upperCrossPts = drapedPoints(upperCrossCoords);
  upperCrossPts[0].y = westPts[3].y;
  upperCrossPts[3].y = mainPts[12].y;
  upperCrossPts[upperCrossPts.length - 1].y = eastPts[6].y;
  const upperCrossTrail = registerTrail(
    'uppercross', 'UPPER TIMBER TRAVERSE', 'blue', 5.0, 'dirt', upperCrossPts,
    (s, len) =>
      bridgeBump(s, len * .24, 1.8, 9.5, 1.85)
      + tabletop(s, len * .44, 9, 6, 10, 2.3)
      + rollerPack(s, len * .64, 3, 19, 1.5),
    () => false
  );

  // Trail 10: GLACIER BOWL EXPRESS (Black High-Speed Jump & Gap Line)
  const glacierWestCoords: Array<[number, number]> = [
    [-340, 65], [-460, -35], [-590, -165], [-700, -330], [-760, -510], [-685, -695],
    [-775, -885], [-700, -1075], [-765, -1275], [-680, -1470], [-610, -1610],
    [-585, -1695], [-585, -1740], [-585, -1798],
  ];
  const glacierWestPts = drapedPoints(glacierWestCoords);
  glacierWestPts[0].y = Math.max(465, rawHeight(-340, 65));
  glacierWestPts[glacierWestPts.length - 3].y = 12.25;
  glacierWestPts[glacierWestPts.length - 2].y = 12.2;
  glacierWestPts[glacierWestPts.length - 1].y = 12.2;
  const glacierWestTrail = registerTrail(
    'glacierwest', 'GLACIER BOWL EXPRESS', 'black', 6.4, 'dirt', glacierWestPts,
    (s, len) =>
      tabletop(s, len * .12, 9, 7, 11, 1.8)
      + tabletop(s, len * .24, 12, 7, 12, 3.1)
      + tabletop(s, len * .30, 12, 8, 13, 3.5)
      + tabletop(s, len * .36, 13, 8, 13, 3.8)
      + whaleTail(s, len * .50, 13, 14, 3.3)
      + tabletop(s, len * .865, 11, 7, 11, 3.0),
    () => false
  );

  // Trail 11: WEST CANYON ENDURO (Pro Double-Black Technical Enduro — Dual Gaps, Rock Steps, Drop, Skinny)
  const westCanyonCoords: Array<[number, number]> = [
    [-700, -330], [-815, -455], [-925, -615], [-880, -795], [-955, -975],
    [-895, -1165], [-935, -1355], [-875, -1535], [-825, -1640],
    [-805, -1695], [-805, -1740], [-805, -1798],
  ];
  const westCanyonPts = drapedPoints(westCanyonCoords);
  westCanyonPts[0].y = glacierWestPts[3].y;
  westCanyonPts[westCanyonPts.length - 3].y = 12.25;
  westCanyonPts[westCanyonPts.length - 2].y = 12.2;
  westCanyonPts[westCanyonPts.length - 1].y = 12.2;
  const westCanyonTrail = registerTrail(
    'westcanyon', 'WEST CANYON ENDURO', 'pro', 5.4, 'dirt', westCanyonPts,
    (s, len) =>
      rollerPack(s, len * .16, 4, 19, 2.0)
      + tabletop(s, len * .74, 11, 7, 11, 2.9)
      + tabletop(s, len * .81, 12, 7, 12, 3.5),
    () => false
  );

  // Trail 12: EAST PEAK RIDGE (Black Alpine Ridge — 4-Pack Tables, Sky-Bridge, Canyon Gap, Drop)
  const glacierEastCoords: Array<[number, number]> = [
    [355, 65], [475, -35], [600, -165], [705, -335], [770, -520], [690, -700],
    [775, -885], [695, -1075], [755, -1275], [670, -1470], [605, -1610],
    [585, -1695], [585, -1740], [585, -1798],
  ];
  const glacierEastPts = drapedPoints(glacierEastCoords);
  glacierEastPts[0].y = Math.max(460, rawHeight(355, 65));
  glacierEastPts[glacierEastPts.length - 3].y = 12.25;
  glacierEastPts[glacierEastPts.length - 2].y = 12.2;
  glacierEastPts[glacierEastPts.length - 1].y = 12.2;
  const glacierEastTrail = registerTrail(
    'glaciereast', 'EAST PEAK RIDGE', 'black', 6.4, 'dirt', glacierEastPts,
    (s, len) =>
      tabletop(s, len * .11, 9, 7, 11, 1.7)
      + tabletop(s, len * .23, 11, 7, 12, 3.0)
      + tabletop(s, len * .30, 12, 8, 13, 3.5)
      + tabletop(s, len * .37, 13, 8, 13, 3.9)
      + tabletop(s, len * .44, 12, 8, 12, 3.4)
      + rollerPack(s, len * .54, 3, 20, 2.1),
    () => false
  );

  // Trail 13: SUNSET BLUFF FREERIDE (Pro Double-Black Freeride — Dual Gaps, Rock Steps, Drop, Whale-Tail)
  const eastBluffCoords: Array<[number, number]> = [
    [705, -335], [820, -460], [930, -625], [885, -805], [955, -990],
    [890, -1180], [935, -1370], [875, -1545], [825, -1640],
    [805, -1695], [805, -1740], [805, -1798],
  ];
  const eastBluffPts = drapedPoints(eastBluffCoords);
  eastBluffPts[0].y = glacierEastPts[3].y;
  eastBluffPts[eastBluffPts.length - 3].y = 12.25;
  eastBluffPts[eastBluffPts.length - 2].y = 12.2;
  eastBluffPts[eastBluffPts.length - 1].y = 12.2;
  const eastBluffTrail = registerTrail(
    'eastbluff', 'SUNSET BLUFF FREERIDE', 'pro', 5.6, 'dirt', eastBluffPts,
    (s, len) =>
      whaleTail(s, len * .15, 13, 14, 3.4)
      + tabletop(s, len * .27, 9, 7, 11, 1.8)
      + bridgeBump(s, len * .73, 6.0, 11, 1.2)
      + tabletop(s, len * .84, 12, 7, 12, 3.4),
    () => false
  );

  // Trail 14: SUMMIT WEST LINK (Blue Upper Link + Side Drop)
  const summitWestCoords: Array<[number, number]> = [
    [-128, -205], [-275, -245], [-445, -280], [-595, -305], [-700, -330],
  ];
  const summitWestPts = drapedPoints(summitWestCoords);
  summitWestPts[0].y = alpinePts[2].y;
  summitWestPts[summitWestPts.length - 1].y = glacierWestPts[3].y;
  const summitWestTrail = registerTrail(
    'summitwest', 'SUMMIT WEST LINK', 'blue', 5.4, 'dirt', summitWestPts,
    (s, len) =>
      tabletop(s, len * .18, 9, 5, 10, 2.2)
      + rollerPack(s, len * .34, 3, 19, 1.6)
      + tabletop(s, len * .68, 10, 6, 11, 2.7),
    () => false
  );

  // Trail 15: SUMMIT EAST LINK (Blue Upper Link + Side Log Ride)
  const summitEastCoords: Array<[number, number]> = [
    [6, -48], [65, -98], [165, -148], [305, -205], [370, -225], [455, -258], [595, -298], [705, -335],
  ];
  const summitEastPts = drapedPoints(summitEastCoords);
  summitEastPts[0].y = mainPts[1].y;
  summitEastPts[summitEastPts.length - 1].y = glacierEastPts[3].y;
  finalizeTrailHeights(summitEastPts, [0, summitEastPts.length - 1], 0, 0.38);
  const summitEastTrail = registerTrail(
    'summiteast', 'SUMMIT EAST LINK', 'blue', 5.4, 'dirt', summitEastPts,
    (s, len) =>
      tabletop(s, len * .26, 10, 6, 11, 2.5)
      + tabletop(s, len * .45, 9, 6, 10, 2.3)
      + rollerPack(s, len * .62, 3, 19, 1.6),
    () => false
  );

  // Trail 16: HIGHLAND OUTER TRAVERSE (Green Connector + Side Log Ride)
  const highlandCrossCoords: Array<[number, number]> = [
    [-925, -615], [-810, -655], [-685, -695], [-580, -748], [-495, -790],
  ];
  const highlandCrossPts = drapedPoints(highlandCrossCoords);
  highlandCrossPts[0].y = westCanyonPts[2].y;
  highlandCrossPts[2].y = glacierWestPts[5].y;
  highlandCrossPts[4].y = shadowPts[2].y;
  finalizeTrailHeights(highlandCrossPts, [0, 2, 4], 0, 0.38);
  const highlandCrossTrail = registerTrail(
    'highlandcross', 'HIGHLAND TRAVERSE', 'green', 5.2, 'dirt', highlandCrossPts,
    (s, len) =>
      bridgeBump(s, len * .28, 1.8, 9.5, 1.85)
      + tabletop(s, len * .50, 8, 5, 9, 1.8)
      + rollerPack(s, len * .72, 3, 18, 1.4),
    () => false
  );

  // Trail 17: EAST BOWL TRAVERSE (Blue Connector + Side Skinny)
  const eastCrossCoords: Array<[number, number]> = [
    [485, -615], [580, -655], [690, -700], [795, -752], [885, -805],
  ];
  const eastCrossPts = drapedPoints(eastCrossCoords);
  eastCrossPts[0].y = sunrisePts[3].y;
  eastCrossPts[2].y = glacierEastPts[5].y;
  eastCrossPts[4].y = eastBluffPts[3].y;
  finalizeTrailHeights(eastCrossPts, [0, 2, 4], 0, 0.38);
  const eastCrossTrail = registerTrail(
    'eastcross', 'EAST BOWL TRAVERSE', 'blue', 5.0, 'dirt', eastCrossPts,
    (s, len) =>
      rollerPack(s, len * .26, 3, 18, 1.5)
      + tabletop(s, len * .48, 8, 5, 9, 2.1)
      + bridgeBump(s, len * .70, 1.8, 9.5, 1.85),
    () => false
  );

  // Trail 18: KOMOREBI WOODS FLOW (Green Forest Flow + Side Log Ride & Seesaw)
  const woodsFlowCoords: Array<[number, number]> = [
    [-290, -1085], [-355, -1205], [-330, -1345], [-385, -1485], [-365, -1610], [-360, -1695], [-360, -1740], [-360, -1798],
  ];
  const woodsFlowPts = drapedPoints(woodsFlowCoords);
  woodsFlowPts[0].y = westPts[7].y;
  woodsFlowPts[woodsFlowPts.length - 3].y = 12.25;
  woodsFlowPts[woodsFlowPts.length - 2].y = 12.2;
  woodsFlowPts[woodsFlowPts.length - 1].y = 12.2;
  finalizeTrailHeights(woodsFlowPts, [0, woodsFlowPts.length - 3, woodsFlowPts.length - 2, woodsFlowPts.length - 1], 1.2, 0.38);
  const woodsFlowTrail = registerTrail(
    'woodsflow', 'KOMOREBI WOODS FLOW', 'green', 5.6, 'dirt', woodsFlowPts,
    (s, len) =>
      rollerPack(s, len * .18, 4, 18, 1.6)
      + bridgeBump(s, len * .42, 6.0, 11, 1.2)
      + tabletop(s, len * .59, 9, 6, 10, 2.2)
      + tabletop(s, len * .71, 10, 6, 11, 2.5)
      + rollerPack(s, len * .81, 3, 17, 1.4),
    () => false
  );

  // Trail 19: EAST GLADE EXPRESS (Blue Flow & Drop + Side Shark-Fin)
  const eastGladeCoords: Array<[number, number]> = [
    [475, -1135], [535, -1265], [475, -1405], [510, -1535], [465, -1635], [445, -1695], [445, -1740], [445, -1798],
  ];
  const eastGladePts = drapedPoints(eastGladeCoords);
  eastGladePts[0].y = sunrisePts[6].y;
  eastGladePts[eastGladePts.length - 3].y = 12.25;
  eastGladePts[eastGladePts.length - 2].y = 12.2;
  eastGladePts[eastGladePts.length - 1].y = 12.2;
  const eastGladeTrail = registerTrail(
    'eastglade', 'EAST GLADE EXPRESS', 'blue', 5.8, 'dirt', eastGladePts,
    (s, len) =>
      tabletop(s, len * .20, 11, 6, 11, 2.7)
      + tabletop(s, len * .32, 11, 7, 12, 3.2)
      + rollerPack(s, len * .40, 3, 18, 1.7)
      + tabletop(s, len * .57, 10, 6, 11, 2.8),
    () => false
  );

  // Trail 20: SOUTH VALLEY MEADOW (Green Valley Flow + Side Skinny & Drop)
  const southMeadowCoords: Array<[number, number]> = [
    [-1065, -1782],
    ...bridgeXs.map(bx => [bx, -1798] as [number, number]),
    [1065, -1782],
  ];
  const southMeadowPts = southMeadowCoords.map(([x, z], idx) =>
    new THREE.Vector3(x, idx >= 1 && idx <= southMeadowCoords.length - 2 ? 12.2 : Math.max(12.2, rawHeight(x, z)), z)
  );
  const southMeadowTrail = registerTrail(
    'southmeadow', 'SOUTH VALLEY MEADOW', 'green', 5.4, 'dirt', southMeadowPts,
    (s, len) =>
      rollerPack(s, len * .09, 4, 18, 1.25)
      + tabletop(s, len * .18, 7, 4, 8, 1.7)
      + tabletop(s, len * .25, 7, 4, 8, 1.8)
      + rollerPack(s, len * .38, 4, 18, 1.25)
      + tabletop(s, len * .55, 7, 4.5, 8, 1.8)
      + rollerPack(s, len * .70, 4, 18, 1.3)
      + tabletop(s, len * .83, 7, 4.5, 8, 1.8)
      + tabletop(s, len * .91, 7, 4.5, 8, 1.9),
    () => false
  );

  function downhillDrapedPoints(coords: Array<[number, number]>, startY?: number, endY?: number, minDrop = 2.0): THREE.Vector3[] {
    const pts = coords.map(([x, z]) => new THREE.Vector3(x, rawHeight(x, z), z));
    const pinned: number[] = [];
    if (startY !== undefined) { pts[0].y = startY; pinned.push(0); }
    if (endY !== undefined) {
      const n = pts.length;
      if (n >= 4 && Math.abs(pts[n - 1].z + 1798) < 5) {
        pts[n - 3].y = 12.25;
        pts[n - 2].y = 12.2;
        pts[n - 1].y = 12.2;
        pinned.push(n - 3, n - 2, n - 1);
      } else {
        pts[n - 1].y = endY;
        pinned.push(n - 1);
      }
    }
    return finalizeTrailHeights(pts, pinned, minDrop, 0.42);
  }

  // Trail 21: KOMOREBI NORTH PEAK (Blue High Alpine Ridge feeding into Summit Trailhead)
  const northRidgeCoords: Array<[number, number]> = [
    [-35, 295], [14, 210], [-16, 132], [10, 62], [0, 0],
  ];
  const northRidgeStartY = Math.min(mainPts[0].y + 82, Math.max(512, rawHeight(-35, 295)));
  const northRidgePts = downhillDrapedPoints(northRidgeCoords, northRidgeStartY, mainPts[0].y, 6.0);
  const northRidgeTrail = registerTrail(
    'northridge', 'KOMOREBI NORTH PEAK', 'blue', 6.4, 'dirt', northRidgePts,
    (s, len) =>
      tabletop(s, len * .24, 9, 7, 11, 1.7)
      + rollerPack(s, len * .46, 3, 19, 1.7)
      + tabletop(s, len * .74, 11, 7, 11, 2.8),
    () => false
  );

  // Trail 22: NORTHWEST CHUTE (Pro Double-Black Rim — Dual Canyon Gaps, Rock Steps, Drop)
  const nwGlacierCoords: Array<[number, number]> = [
    [-340, 65], [-490, 55], [-665, -20], [-820, -145], [-925, -295], [-1015, -475],
    [-1055, -675], [-1035, -885], [-1065, -1095], [-1030, -1315], [-1020, -1525],
    [-1020, -1655], [-1020, -1695], [-1020, -1740], [-1020, -1798],
  ];
  const nwGlacierPts = downhillDrapedPoints(nwGlacierCoords, glacierWestPts[0].y, 12.2, 2.8);
  nwGlacierPts[nwGlacierPts.length - 3].y = 12.25;
  nwGlacierPts[nwGlacierPts.length - 2].y = 12.2;
  nwGlacierPts[nwGlacierPts.length - 1].y = 12.2;
  const nwGlacierTrail = registerTrail(
    'nwglacier', 'NORTHWEST CHUTE', 'pro', 5.6, 'dirt', nwGlacierPts,
    (s, len) =>
      tabletop(s, len * .14, 9, 7, 11, 1.8)
      + rollerPack(s, len * .24, 4, 19, 2.0)
      + tabletop(s, len * .78, 12, 7, 12, 3.5),
    () => false
  );

  // Trail 23: NORTHEAST RIDGE (Pro Double-Black Rim — Whale-Tail, Shark-Fin, Dual Gaps, Drop)
  const neBluffCoords: Array<[number, number]> = [
    [355, 65], [510, 55], [680, -25], [835, -155], [945, -310], [1025, -490],
    [1065, -690], [1035, -900], [1065, -1115], [1035, -1330], [1020, -1535],
    [1020, -1655], [1020, -1695], [1020, -1740], [1020, -1798],
  ];
  const neBluffPts = downhillDrapedPoints(neBluffCoords, glacierEastPts[0].y, 12.2, 2.8);
  neBluffPts[neBluffPts.length - 3].y = 12.25;
  neBluffPts[neBluffPts.length - 2].y = 12.2;
  neBluffPts[neBluffPts.length - 1].y = 12.2;
  const neBluffTrail = registerTrail(
    'nebluff', 'NORTHEAST RIDGE', 'pro', 5.6, 'dirt', neBluffPts,
    (s, len) =>
      whaleTail(s, len * .15, 13, 14, 3.3)
      + tabletop(s, len * .45, 12, 8, 13, 3.7)
      + bridgeBump(s, len * .81, 6.0, 11, 1.2),
    () => false
  );

  // Trail 24: PINE CREEK GULLY (Black Mid-West Corridor — Canyon Gap, Skinny, Log Ride, Drop)
  const westChuteCoords: Array<[number, number]> = [
    [-445, -280], [-555, -405], [-585, -565], [-580, -748], [-615, -935], [-575, -1135],
    [-605, -1330], [-540, -1505], [-490, -1635], [-475, -1695], [-475, -1740], [-475, -1798],
  ];
  const westChutePts = downhillDrapedPoints(westChuteCoords, summitWestPts[2].y, 12.2, 2.5);
  westChutePts[3].y = highlandCrossPts[3].y;
  westChutePts[westChutePts.length - 3].y = 12.25;
  westChutePts[westChutePts.length - 2].y = 12.2;
  westChutePts[westChutePts.length - 1].y = 12.2;
  finalizeTrailHeights(westChutePts, [0, 3, westChutePts.length - 3, westChutePts.length - 2, westChutePts.length - 1], 1.5, 0.40);
  const westChuteTrail = registerTrail(
    'westchute', 'PINE CREEK GULLY', 'black', 5.4, 'dirt', westChutePts,
    (s, len) =>
      tabletop(s, len * .33, 10, 6, 11, 2.7)
      + tabletop(s, len * .42, 11, 7, 12, 3.2)
      + rollerPack(s, len * .82, 3, 18, 1.8),
    () => false
  );

  // Trail 25: MAPLE COULOIR (Black Mid-East Corridor — Rock Slab, Whale-Tail, Shark-Fin, Canyon Gap, Drop)
  const eastChuteCoords: Array<[number, number]> = [
    [455, -258], [565, -390], [595, -555], [580, -655], [570, -735], [625, -925], [590, -1125],
    [610, -1325], [555, -1500], [515, -1630], [515, -1695], [515, -1740], [515, -1798],
  ];
  const eastChutePts = downhillDrapedPoints(eastChuteCoords, summitEastPts[5].y, 12.2, 2.5);
  eastChutePts[3].y = eastCrossPts[1].y;
  eastChutePts[eastChutePts.length - 3].y = 12.25;
  eastChutePts[eastChutePts.length - 2].y = 12.2;
  eastChutePts[eastChutePts.length - 1].y = 12.2;
  finalizeTrailHeights(eastChutePts, [0, 3, eastChutePts.length - 3, eastChutePts.length - 2, eastChutePts.length - 1], 1.5, 0.40);
  const eastChuteTrail = registerTrail(
    'eastchute', 'MAPLE COULOIR', 'black', 5.6, 'dirt', eastChutePts,
    (s, len) =>
      tabletop(s, len * .18, 9, 7, 11, 1.7)
      + whaleTail(s, len * .31, 13, 14, 3.2)
      + rollerPack(s, len * .47, 3, 18, 1.9)
      + tabletop(s, len * .84, 11, 7, 12, 3.1),
    () => false
  );

  // Trail 26: HIDDEN HOLLOW (Green Inner-West Flow + Side Seesaw & Drop)
  const innerWestCoords: Array<[number, number]> = [
    [-110, -415], [-165, -525], [-155, -675], [-185, -835], [-135, -985], [-175, -1135],
    [-130, -1265], [-105, -1410], [-75, -1560], [-65, -1655], [-65, -1695], [-65, -1740], [-65, -1798],
  ];
  const innerWestPts = downhillDrapedPoints(innerWestCoords, westPts[1].y, 12.2, 2.2);
  innerWestPts[innerWestPts.length - 3].y = 12.25;
  innerWestPts[innerWestPts.length - 2].y = 12.2;
  innerWestPts[innerWestPts.length - 1].y = 12.2;
  const innerWestTrail = registerTrail(
    'innerwest', 'HIDDEN HOLLOW', 'green', 5.4, 'dirt', innerWestPts,
    (s, len) =>
      rollerPack(s, len * .16, 4, 18, 1.55)
      + tabletop(s, len * .29, 8, 5, 9, 2.0)
      + bridgeBump(s, len * .56, 6.0, 11, 1.2)
      + tabletop(s, len * .70, 9, 6, 10, 2.3)
      + tabletop(s, len * .80, 10, 6, 10, 2.6),
    () => false
  );

  // Trail 27: FERN VALLEY FLOW (Green Inner-East Flow + Side Sky-Bridge & Skinny)
  const innerEastCoords: Array<[number, number]> = [
    [225, -455], [170, -575], [165, -720], [195, -870], [145, -1015], [165, -1175],
    [115, -1330], [88, -1485], [65, -1625], [65, -1695], [65, -1740], [65, -1798],
  ];
  const innerEastPts = downhillDrapedPoints(innerEastCoords, eastPts[2].y, 12.2, 2.2);
  innerEastPts[innerEastPts.length - 3].y = 12.25;
  innerEastPts[innerEastPts.length - 2].y = 12.2;
  innerEastPts[innerEastPts.length - 1].y = 12.2;
  const innerEastTrail = registerTrail(
    'innereast', 'FERN VALLEY FLOW', 'green', 5.6, 'dirt', innerEastPts,
    (s, len) =>
      rollerPack(s, len * .16, 4, 18, 1.55)
      + tabletop(s, len * .27, 8, 5, 9, 2.0)
      + tabletop(s, len * .55, 9, 7, 11, 1.6)
      + tabletop(s, len * .69, 10, 6, 10, 2.4)
      + tabletop(s, len * .79, 10, 6, 11, 2.7),
    () => false
  );

  // Trail 28: ALPINE WEST TRAVERSE (Green High-Mountain Connector + Side Log Ride)
  const upperWestCrossCoords: Array<[number, number]> = [
    [-665, -20], [-590, -165], [-275, -245], [-215, -275], [-110, -415],
  ];
  const upperWestCrossPts = drapedPoints(upperWestCrossCoords);
  upperWestCrossPts[0].y = nwGlacierPts[2].y;
  upperWestCrossPts[1].y = glacierWestPts[2].y;
  upperWestCrossPts[2].y = summitWestPts[1].y;
  upperWestCrossPts[3].y = alpinePts[3].y;
  upperWestCrossPts[4].y = westPts[1].y;
  const upperWestCrossTrail = registerTrail(
    'upperwestcross', 'ALPINE WEST TRAVERSE', 'green', 5.2, 'dirt', upperWestCrossPts,
    (s, len) =>
      rollerPack(s, len * .25, 3, 18, 1.4)
      + bridgeBump(s, len * .62, 1.8, 9.5, 1.85)
      + tabletop(s, len * .82, 8, 5, 9, 1.9),
    () => false
  );

  // Trail 29: ALPINE EAST TRAVERSE (Green High-Mountain Connector + Side Skinny)
  const upperEastCrossCoords: Array<[number, number]> = [
    [680, -25], [600, -165], [370, -225], [235, -385], [170, -575],
  ];
  const upperEastCrossPts = drapedPoints(upperEastCrossCoords);
  upperEastCrossPts[0].y = neBluffPts[2].y;
  upperEastCrossPts[1].y = glacierEastPts[2].y;
  upperEastCrossPts[2].y = summitEastPts[4].y;
  upperEastCrossPts[3].y = sunrisePts[1].y;
  upperEastCrossPts[4].y = innerEastPts[1].y;
  const upperEastCrossTrail = registerTrail(
    'uppereastcross', 'ALPINE EAST TRAVERSE', 'green', 5.2, 'dirt', upperEastCrossPts,
    (s, len) =>
      bridgeBump(s, len * .32, 1.8, 9.5, 1.85)
      + tabletop(s, len * .52, 8, 5, 9, 1.9)
      + rollerPack(s, len * .70, 3, 18, 1.4),
    () => false
  );

  // Trail 30: CANYON WEST TRAVERSE (Blue Cross-Connector + Side Rock Steps)
  const lowerWestCrossCoords: Array<[number, number]> = [
    [-880, -795], [-775, -885], [-615, -935], [-520, -1100], [-355, -1205], [-245, -1235], [-130, -1265], [-60, -1380],
  ];
  const lowerWestCrossPts = drapedPoints(lowerWestCrossCoords);
  lowerWestCrossPts[0].y = westCanyonPts[3].y;
  lowerWestCrossPts[1].y = glacierWestPts[6].y;
  lowerWestCrossPts[2].y = westChutePts[4].y;
  lowerWestCrossPts[3].y = shadowPts[4].y;
  lowerWestCrossPts[4].y = woodsFlowPts[1].y;
  lowerWestCrossPts[5].y = westPts[8].y;
  lowerWestCrossPts[6].y = innerWestPts[6].y;
  lowerWestCrossPts[7].y = mainPts[21].y;
  finalizeTrailHeights(lowerWestCrossPts, [0, 1, 2, 3, 4, 5, 6, 7], 0, 0.38);
  const lowerWestCrossTrail = registerTrail(
    'lowerwestcross', 'CANYON WEST TRAVERSE', 'blue', 5.0, 'dirt', lowerWestCrossPts,
    (s, len) =>
      tabletop(s, len * .20, 9, 6, 10, 2.3)
      + bridgeBump(s, len * .35, 6.0, 9.5, .50)
      + tabletop(s, len * .54, 10, 6, 10, 2.6)
      + rollerPack(s, len * .72, 3, 18, 1.5),
    () => false
  );

  // Trail 31: GLADE EAST TRAVERSE (Blue Cross-Connector + Optional Seesaw)
  const lowerEastCrossCoords: Array<[number, number]> = [
    [885, -805], [775, -885], [625, -925], [520, -955], [395, -1065], [235, -1180], [115, -1330], [10, -1475],
  ];
  const lowerEastCrossPts = drapedPoints(lowerEastCrossCoords);
  lowerEastCrossPts[0].y = eastBluffPts[3].y;
  lowerEastCrossPts[1].y = glacierEastPts[6].y;
  lowerEastCrossPts[2].y = eastChutePts[5].y;
  lowerEastCrossPts[3].y = sunrisePts[5].y;
  lowerEastCrossPts[5].y = eastPts[7].y;
  lowerEastCrossPts[6].y = innerEastPts[6].y;
  lowerEastCrossPts[7].y = mainPts[22].y;
  finalizeTrailHeights(lowerEastCrossPts, [0, 1, 2, 3, 5, 6, 7], 0, 0.38);
  const lowerEastCrossTrail = registerTrail(
    'lowereastcross', 'GLADE EAST TRAVERSE', 'blue', 5.0, 'dirt', lowerEastCrossPts,
    (s, len) =>
      rollerPack(s, len * .26, 3, 18, 1.5)
      + tabletop(s, len * .54, 9, 6, 10, 2.3)
      + bridgeBump(s, len * .75, 1.8, 9.5, 1.85)
      + tabletop(s, len * .84, 10, 6, 10, 2.5),
    () => false
  );

  // Trail 32: WEST VALLEY RETURN (Green South Valley Feeder + Side Drop)
  const southWestReturnCoords: Array<[number, number]> = [
    [-1020, -1798], [-920, -1875], [-740, -1940], [-540, -1975], [-340, -1965], [-195, -1920], [-112, -1895],
  ];
  const southWestReturnPts = southWestReturnCoords.map(([x, z], idx) =>
    new THREE.Vector3(x, idx === 0 ? 12.2 : idx === southWestReturnCoords.length - 1 ? baseCampBenchY(-1895) : Math.max(10.5, rawHeight(x, z)), z)
  );
  const southWestReturnTrail = registerTrail(
    'southwestreturn', 'WEST VALLEY RETURN', 'green', 5.4, 'dirt', southWestReturnPts,
    (s, len) =>
      rollerPack(s, len * .24, 4, 18, 1.35)
      + tabletop(s, len * .48, 8, 5, 9, 1.9)
      + tabletop(s, len * .62, 8, 5, 9, 2.0)
      + tabletop(s, len * .74, 9, 5, 9, 2.2),
    () => false
  );

  // Trail 33: EAST VALLEY RETURN (Green South Valley Feeder + Side Skinny)
  const southEastReturnCoords: Array<[number, number]> = [
    [1020, -1798], [920, -1875], [740, -1940], [540, -1975], [340, -1965], [195, -1920], [106, -1895],
  ];
  const southEastReturnPts = southEastReturnCoords.map(([x, z], idx) =>
    new THREE.Vector3(x, idx === 0 ? 12.2 : idx === southEastReturnCoords.length - 1 ? baseCampBenchY(-1895) : Math.max(10.5, rawHeight(x, z)), z)
  );
  const southEastReturnTrail = registerTrail(
    'southeastreturn', 'EAST VALLEY RETURN', 'green', 5.4, 'dirt', southEastReturnPts,
    (s, len) =>
      tabletop(s, len * .25, 8, 5, 9, 2.0)
      + tabletop(s, len * .37, 9, 5, 9, 2.2)
      + tabletop(s, len * .52, 8, 5, 9, 1.9)
      + rollerPack(s, len * .68, 4, 18, 1.35),
    () => false
  );

  // Optional A/B Line & Side-Hit Features Registry:
  // - Hard trails (black/pro): A-Line on centerline (gaps, drops, rock steps, shark-fins, skybridges), with bypasses or committed pro lines (hasBypass: false).
  // - Easy/Flow trails (green/blue): Easy flow on centerline; hard features placed off to the side via addSideHard().
  const optionalFeatures: OptionalFeature[] = [];
  type OptParams = {
    coreHalf?: number;
    halfSpan?: number;
    aHalfW?: number;
    height?: number;
    lipLen?: number;
    gapLen?: number;
    landLen?: number;
    hasBypass?: boolean;
  };
  function buildOptEntry(
    trail: BuiltTrail,
    kind: OptionalFeatureKind,
    frac: number,
    bSide: 1 | -1,
    offsetMag: number,
    hardOnSide: boolean,
    opts?: OptParams
  ) {
    const lipLen = opts?.lipLen ?? 14;
    const gapLen = opts?.gapLen ?? 20;
    const landLen = opts?.landLen ?? 13;
    const effectiveOffset = Math.min(offsetMag, hardOnSide ? 46.0 : (kind === 'gap' ? 13.2 : 12.2));
    const defaultCoreHalf = kind === 'gap'
      ? Math.ceil(gapLen * .5 + Math.max(lipLen, landLen) + 2)
      : kind === 'drop' ? 20
        : kind === 'skybridge' ? 20
          : kind === 'stepup' ? 20
            : kind === 'stepdown' ? 20
              : kind === 'chute' ? 18
                : kind === 'offcamber' ? 17
                  : kind === 'sharkfin' ? 14
                    : kind === 'rockslab' ? 15
                      : kind === 'rockgarden' ? 13
                        : kind === 'aframe' ? 13
                          : 13;
    const coreHalf = opts?.coreHalf ?? defaultCoreHalf;
    const baseTurnLen = opts?.halfSpan ? Math.max(18, opts.halfSpan - coreHalf) : (kind === 'gap' ? 24 : 20);
    // Ultra-smooth sweeping high-speed transitions (<= ~18 deg peak with C2 zero-jerk entry/exit)
    const turnLen = hardOnSide
      ? Math.min(72, Math.max(baseTurnLen, Math.round(effectiveOffset * 3.1)))
      : Math.max(baseTurnLen, Math.round(effectiveOffset * 5.4));
    const halfSpan = coreHalf + turnLen;
    const defaultAHalfW = kind === 'gap' ? 4.0
      : kind === 'stepup' ? 3.8
        : kind === 'stepdown' ? 3.6
          : kind === 'chute' ? 3.8
            : kind === 'rockslab' ? 3.4
              : kind === 'sharkfin' ? 3.2
                : kind === 'rockgarden' ? 3.2
                  : kind === 'offcamber' ? 3.0
                    : kind === 'rocksteps' ? 2.8
                      : kind === 'drop' ? 2.6
                        : kind === 'skybridge' ? 2.2
                          : kind === 'aframe' ? 2.1
                            : 1.5;
    const defaultH = kind === 'gap' ? 3.4
      : kind === 'stepup' ? 3.1
        : kind === 'stepdown' ? 2.9
          : kind === 'sharkfin' ? 3.0
            : kind === 'skybridge' ? 2.4
              : kind === 'drop' ? 2.4
                : kind === 'aframe' ? 2.35
                  : kind === 'chute' ? 2.1
                    : kind === 'rockslab' ? 1.95
                      : kind === 'rocksteps' ? .95
                        : kind === 'logride' ? .90
                          : kind === 'offcamber' ? .90
                            : kind === 'rockgarden' ? .68
                              : .55;
    const hasBypass = hardOnSide ? false : (opts?.hasBypass ?? true);
    const entry: OptionalFeature = {
      trail,
      trailIdx: trail.trailIdx,
      kind,
      frac,
      centerS: trail.length * frac,
      coreHalf,
      halfSpan,
      bSide,
      bOffset: hasBypass ? bSide * effectiveOffset : 0,
      hardOnSide,
      sideOffset: hardOnSide ? bSide * effectiveOffset : 0,
      hasBypass,
      aHalfW: opts?.aHalfW ?? defaultAHalfW,
      height: opts?.height ?? defaultH,
      lipLen,
      gapLen,
      landLen,
    };
    optionalFeatures.push(entry);
    trail.optFeatures.push(entry);
    return entry;
  }
  function addOpt(trail: BuiltTrail, kind: OptionalFeatureKind, frac: number, bSide: 1 | -1, bOffsetMag: number, opts?: OptParams) {
    return buildOptEntry(trail, kind, frac, bSide, bOffsetMag, false, opts);
  }
  function addSideHard(trail: BuiltTrail, kind: OptionalFeatureKind, frac: number, side: 1 | -1, sideOffsetMag = 16.5, opts?: OptParams) {
    return buildOptEntry(trail, kind, frac, side, sideOffsetMag, true, opts);
  }

  // ==================== HARD TRAILS: BLACK & PRO (Main-line Gaps & Tech Features) ====================
  // Trail 0: SUNBREAK RIDGE (BLACK) — Whale-Tail, Skinny, Canyon Gap, Shark-Fin, Drop, Main Canyon Gap, Sky-Bridge
  addOpt(mainBaseTrail, 'skinny', .19, -1, 14.0);
  addOpt(mainBaseTrail, 'gap', .295, 1, 16.0, { aHalfW: 3.8, height: 3.4, lipLen: 14, gapLen: 18, landLen: 12 });
  addOpt(mainBaseTrail, 'sharkfin', .378, -1, 14.0, { height: 3.1 });
  addOpt(mainBaseTrail, 'drop', .54, 1, 14.2, { height: 2.6 });
  addOpt(mainBaseTrail, 'gap', .69, -1, 16.0, { aHalfW: 4.0, height: 3.8, lipLen: 16, gapLen: 22, landLen: 14 });
  addOpt(mainBaseTrail, 'skybridge', .908, -1, 14.2, { coreHalf: 21, height: 2.8 });

  // Trail 2: KOMOREBI JUMP LINE (BLACK) — Dual Canyon Gaps, Shark-Fin, Drop
  addOpt(eastTrail, 'gap', .41, -1, 22.0, { height: 3.5, lipLen: 14, gapLen: 20, landLen: 13 });
  addOpt(eastTrail, 'sharkfin', .59, 1, 18.0, { height: 3.1 });
  addOpt(eastTrail, 'gap', .725, -1, 21.5, { height: 3.6, lipLen: 14, gapLen: 19, landLen: 13 });
  addOpt(eastTrail, 'drop', .835, -1, 19.0, { height: 2.5 });

  // Trail 7: SHADOW PINE SINGLETRACK (PRO ◆◆) — Rock Steps, Skinny, Committed Gap, Drop, Log Ride, Lower Gap
  addOpt(shadowTrail, 'rocksteps', .22, 1, 17.5, { height: .95 });
  addOpt(shadowTrail, 'skinny', .30, -1, 16.5);
  addOpt(shadowTrail, 'gap', .38, 1, 21.0, { height: 3.4, lipLen: 13, gapLen: 18, landLen: 12, hasBypass: false });
  addOpt(shadowTrail, 'drop', .48, 1, 18.5, { height: 2.5 });
  addOpt(shadowTrail, 'logride', .58, -1, 16.5, { height: .92 });
  addOpt(shadowTrail, 'gap', .68, -1, 21.5, { height: 3.6, lipLen: 14, gapLen: 19, landLen: 12 });

  // Trail 8: SUNRISE GLADE DH (PRO ◆◆) — Committed Canyon Gap, Sky-Bridge, Drop, Lower Gap
  addOpt(sunriseTrail, 'gap', .48, -1, 22.0, { coreHalf: 24, halfSpan: 42, height: 3.7, lipLen: 14, gapLen: 20, landLen: 13, hasBypass: false });
  addOpt(sunriseTrail, 'skybridge', .64, 1, 19.5, { coreHalf: 19, halfSpan: 35, height: 2.5 });
  addOpt(sunriseTrail, 'drop', .72, -1, 19.0, { coreHalf: 19, halfSpan: 35, height: 2.6 });
  addOpt(sunriseTrail, 'gap', .79, 1, 22.0, { coreHalf: 24, halfSpan: 42, height: 3.6, lipLen: 14, gapLen: 19, landLen: 13 });

  // Trail 10: GLACIER BOWL EXPRESS (BLACK) — Shark-Fin, Canyon Gap, Drop
  addOpt(glacierWestTrail, 'sharkfin', .43, -1, 18.0, { height: 3.1 });
  addOpt(glacierWestTrail, 'gap', .75, -1, 21.5, { height: 3.5, lipLen: 14, gapLen: 19, landLen: 12 });
  addOpt(glacierWestTrail, 'drop', .815, 1, 19.0, { height: 2.5 });

  // Trail 11: WEST CANYON ENDURO (PRO ◆◆) — Committed Gap, Skinny, Rock Steps, Drop, Lower Gap
  addOpt(westCanyonTrail, 'gap', .26, -1, 21.5, { coreHalf: 24, halfSpan: 42, height: 3.5, lipLen: 14, gapLen: 19, landLen: 12, hasBypass: false });
  addOpt(westCanyonTrail, 'skinny', .42, 1, 16.5, { coreHalf: 13, halfSpan: 30 });
  addOpt(westCanyonTrail, 'rocksteps', .50, -1, 17.5, { coreHalf: 13, halfSpan: 30, height: 1.0 });
  addOpt(westCanyonTrail, 'drop', .58, 1, 18.5, { coreHalf: 19, halfSpan: 36, height: 2.5 });
  addOpt(westCanyonTrail, 'gap', .67, -1, 21.5, { coreHalf: 24, halfSpan: 42, height: 3.6, lipLen: 14, gapLen: 19, landLen: 13 });

  // Trail 12: EAST PEAK RIDGE (BLACK) — Sky-Bridge, Canyon Gap, Drop
  addOpt(glacierEastTrail, 'skybridge', .64, -1, 19.5, { height: 2.5 });
  addOpt(glacierEastTrail, 'gap', .74, 1, 21.5, { height: 3.5, lipLen: 14, gapLen: 19, landLen: 12 });
  addOpt(glacierEastTrail, 'drop', .82, 1, 19.0, { height: 2.5 });

  // Trail 13: SUNSET BLUFF FREERIDE (PRO ◆◆) — Rock Steps, Committed Gap, Drop, Lower Gap
  addOpt(eastBluffTrail, 'rocksteps', .34, 1, 17.5, { coreHalf: 13, halfSpan: 30, height: 1.0 });
  addOpt(eastBluffTrail, 'gap', .43, -1, 21.5, { coreHalf: 24, halfSpan: 42, height: 3.6, lipLen: 13, gapLen: 19, landLen: 12, hasBypass: false });
  addOpt(eastBluffTrail, 'drop', .56, 1, 18.5, { height: 2.5 });
  addOpt(eastBluffTrail, 'gap', .65, -1, 21.5, { coreHalf: 24, halfSpan: 42, height: 3.5, lipLen: 13, gapLen: 18, landLen: 12 });

  // Trail 22: NORTHWEST CHUTE (PRO ◆◆) — Rock Steps, Committed Gap, Drop, Lower Gap
  addOpt(nwGlacierTrail, 'rocksteps', .34, 1, 17.5, { height: 1.0 });
  addOpt(nwGlacierTrail, 'gap', .46, -1, 21.5, { height: 3.5, lipLen: 14, gapLen: 19, landLen: 12, hasBypass: false });
  addOpt(nwGlacierTrail, 'drop', .57, -1, 18.5, { height: 2.5 });
  addOpt(nwGlacierTrail, 'gap', .67, 1, 21.5, { height: 3.6, lipLen: 14, gapLen: 19, landLen: 12 });

  // Trail 23: NORTHEAST RIDGE (PRO ◆◆) — Shark-Fin, Committed Gap, Drop, Lower Gap
  addOpt(neBluffTrail, 'sharkfin', .35, -1, 18.0, { height: 3.1 });
  addOpt(neBluffTrail, 'gap', .54, 1, 21.5, { height: 3.6, lipLen: 14, gapLen: 19, landLen: 12, hasBypass: false });
  addOpt(neBluffTrail, 'drop', .65, 1, 18.5, { height: 2.5 });
  addOpt(neBluffTrail, 'gap', .73, -1, 21.5, { height: 3.5, lipLen: 13, gapLen: 18, landLen: 12 });

  // Trail 24: PINE CREEK GULLY (BLACK) — Skinny, Log Ride, Canyon Gap, Drop
  addOpt(westChuteTrail, 'skinny', .20, -1, 16.5);
  addOpt(westChuteTrail, 'logride', .51, 1, 16.5, { height: .90 });
  addOpt(westChuteTrail, 'gap', .64, 1, 21.0, { height: 3.3, lipLen: 13, gapLen: 17, landLen: 12 });
  addOpt(westChuteTrail, 'drop', .74, -1, 18.5, { height: 2.4 });

  // Trail 25: MAPLE COULOIR (BLACK) — Shark-Fin, Canyon Gap, Drop
  addOpt(eastChuteTrail, 'sharkfin', .39, 1, 18.0, { height: 3.0 });
  addOpt(eastChuteTrail, 'gap', .63, -1, 21.0, { height: 3.4, lipLen: 13, gapLen: 18, landLen: 12 });
  addOpt(eastChuteTrail, 'drop', .76, -1, 18.5, { height: 2.4 });

  // ==================== INTERMEDIATE TRAILS: BLUE (A/B Features + Hard Side Spurs) ====================
  // Trail 1: CEDAR SWITCHBACKS (BLUE)
  addOpt(westTrail, 'drop', .32, -1, 19.0, { height: 2.4 });
  addOpt(westTrail, 'logride', .57, 1, 16.5, { height: .92 });
  addSideHard(westTrail, 'gap', .75, -1, 17.5, { coreHalf: 19, halfSpan: 35, height: 2.8, lipLen: 11, gapLen: 14, landLen: 10 });
  // Trail 9: UPPER TIMBER TRAVERSE (BLUE)
  addSideHard(upperCrossTrail, 'drop', .50, 1, 17.0, { coreHalf: 14, halfSpan: 28, height: 2.2 });
  // Trail 14: SUMMIT WEST LINK (BLUE)
  addSideHard(summitWestTrail, 'drop', .52, -1, 17.0, { coreHalf: 14, halfSpan: 28, height: 2.2 });
  // Trail 15: SUMMIT EAST LINK (BLUE)
  addSideHard(summitEastTrail, 'logride', .48, 1, 16.5, { coreHalf: 11, halfSpan: 24, height: .9 });
  // Trail 17: EAST BOWL TRAVERSE (BLUE)
  addSideHard(eastCrossTrail, 'skinny', .48, -1, 16.0, { coreHalf: 10, halfSpan: 24 });
  // Trail 19: EAST GLADE EXPRESS (BLUE)
  addOpt(eastGladeTrail, 'drop', .65, -1, 18.5, { height: 2.3 });
  addSideHard(eastGladeTrail, 'sharkfin', .78, -1, 17.0, { height: 2.8 });
  // Trail 30: CANYON WEST TRAVERSE (BLUE)
  addSideHard(lowerWestCrossTrail, 'rocksteps', .48, 1, 16.5, { height: .90 });
  // Trail 31: GLADE EAST TRAVERSE (BLUE)
  addOpt(lowerEastCrossTrail, 'seesaw', .46, 1, 16.5);

  // ==================== EASY TRAILS: GREEN (Easy Main Line + Hard Side Hits) ====================
  // Trail 3: VALLEY TRAVERSE (GREEN)
  addSideHard(crossTrail, 'seesaw', .28, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(crossTrail, 'skinny', .75, -1, 16.0, { coreHalf: 10, halfSpan: 24 });
  // Trail 4: RIVERSIDE SINGLETRACK (GREEN)
  addSideHard(riverTrail, 'logride', .215, -1, 16.0, { height: .85 });
  addSideHard(riverTrail, 'seesaw', .73, 1, 16.0);
  // Trail 6: ALPINE CREST FLOW (GREEN)
  addSideHard(alpineTrail, 'skinny', .52, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  // Trail 16: HIGHLAND TRAVERSE (GREEN)
  addSideHard(highlandCrossTrail, 'logride', .72, 1, 16.0, { coreHalf: 10, halfSpan: 24, height: .85 });
  // Trail 18: KOMOREBI WOODS FLOW (GREEN)
  addSideHard(woodsFlowTrail, 'logride', .50, 1, 16.5, { height: .88 });
  addSideHard(woodsFlowTrail, 'seesaw', .82, -1, 16.5);
  // Trail 20: SOUTH VALLEY MEADOW (GREEN)
  addSideHard(southMeadowTrail, 'skinny', .31, 1, 16.0);
  addSideHard(southMeadowTrail, 'drop', .62, -1, 17.0, { height: 2.0 });
  // Trail 26: HIDDEN HOLLOW (GREEN)
  addSideHard(innerWestTrail, 'seesaw', .35, 1, 16.5);
  addSideHard(innerWestTrail, 'drop', .63, -1, 17.5, { height: 2.1 });
  // Trail 27: FERN VALLEY FLOW (GREEN)
  addSideHard(innerEastTrail, 'skybridge', .34, -1, 17.0, { coreHalf: 17, halfSpan: 32, height: 2.2 });
  addSideHard(innerEastTrail, 'skinny', .62, 1, 16.5);
  // Trail 28: ALPINE WEST TRAVERSE (GREEN)
  addSideHard(upperWestCrossTrail, 'logride', .44, -1, 16.0, { coreHalf: 10, halfSpan: 24, height: .85 });
  // Trail 29: ALPINE EAST TRAVERSE (GREEN)
  addSideHard(upperEastCrossTrail, 'skinny', .52, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  // Trail 32: WEST VALLEY RETURN (GREEN)
  addSideHard(southWestReturnTrail, 'drop', .38, -1, 17.0, { height: 2.0 });
  // Trail 33: EAST VALLEY RETURN (GREEN)
  addSideHard(southEastReturnTrail, 'skinny', .48, 1, 16.0);

  // ==================== EXPANDED TRAIL-BUILDING FEATURES (All 34 Trails) ====================
  // Hard trails (black/pro): bonus side hits & technical lines spaced clear of main gaps/junctions
  addSideHard(mainBaseTrail, 'logride', .855, -1, 16.5, { coreHalf: 11, halfSpan: 24, height: .92 });
  addSideHard(eastTrail, 'skybridge', .22, 1, 18.0, { coreHalf: 17, halfSpan: 32, height: 2.3 });
  addSideHard(shadowTrail, 'sharkfin', .855, 1, 17.5, { coreHalf: 14, halfSpan: 28, height: 3.1 });
  addSideHard(sunriseTrail, 'logride', .32, 1, 16.5, { coreHalf: 11, halfSpan: 24, height: .92 });
  addSideHard(glacierWestTrail, 'rocksteps', .21, 1, 17.0, { coreHalf: 12, halfSpan: 26, height: .95 });
  addSideHard(westCanyonTrail, 'skybridge', .84, 1, 18.0, { coreHalf: 17, halfSpan: 32, height: 2.4 });
  addSideHard(glacierEastTrail, 'sharkfin', .26, -1, 17.5, { coreHalf: 14, halfSpan: 28, height: 3.0 });
  addSideHard(eastBluffTrail, 'logride', .22, -1, 16.5, { coreHalf: 11, halfSpan: 24, height: .92 });
  addSideHard(nwGlacierTrail, 'skybridge', .21, -1, 18.0, { coreHalf: 17, halfSpan: 32, height: 2.4 });
  addSideHard(neBluffTrail, 'logride', .23, 1, 16.5, { coreHalf: 11, halfSpan: 24, height: .92 });
  addSideHard(westChuteTrail, 'rocksteps', .36, -1, 17.0, { coreHalf: 12, halfSpan: 26, height: .95 });
  addSideHard(eastChuteTrail, 'skybridge', .48, 1, 18.0, { coreHalf: 17, halfSpan: 32, height: 2.3 });

  // Intermediate trails (blue): fresh optional side hits
  addSideHard(westTrail, 'seesaw', .46, -1, 16.5, { coreHalf: 10, halfSpan: 24 });
  addSideHard(upperCrossTrail, 'skinny', .72, -1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(summitWestTrail, 'logride', .78, 1, 16.0, { coreHalf: 11, halfSpan: 24, height: .88 });
  addSideHard(summitEastTrail, 'drop', .76, -1, 16.5, { coreHalf: 14, halfSpan: 28, height: 2.1 });
  addSideHard(eastCrossTrail, 'drop', .36, 1, 16.5, { coreHalf: 14, halfSpan: 28, height: 2.1 });
  addSideHard(eastGladeTrail, 'logride', .45, 1, 16.0, { coreHalf: 11, halfSpan: 24, height: .88 });
  addSideHard(northRidgeTrail, 'drop', .58, 1, 16.5, { coreHalf: 14, halfSpan: 28, height: 2.2 });
  addSideHard(northRidgeTrail, 'skinny', .82, -1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(lowerWestCrossTrail, 'logride', .68, -1, 16.0, { coreHalf: 11, halfSpan: 24, height: .88 });
  addSideHard(lowerEastCrossTrail, 'skinny', .34, -1, 16.0, { coreHalf: 10, halfSpan: 24 });

  // Easy/flow trails (green): playful side features keeping centerlines smooth & accessible
  addSideHard(skillsAccessTrail, 'seesaw', .48, -1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(skillsAccessTrail, 'skinny', .72, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(riverTrail, 'skinny', .38, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(alpineTrail, 'drop', .28, -1, 16.5, { coreHalf: 14, halfSpan: 28, height: 1.9 });
  addSideHard(highlandCrossTrail, 'seesaw', .40, -1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(woodsFlowTrail, 'skinny', .29, -1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(southMeadowTrail, 'seesaw', .46, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(innerWestTrail, 'logride', .48, -1, 16.0, { coreHalf: 11, halfSpan: 24, height: .85 });
  addSideHard(innerEastTrail, 'seesaw', .48, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(upperWestCrossTrail, 'seesaw', .72, 1, 16.0, { coreHalf: 10, halfSpan: 24 });
  addSideHard(upperEastCrossTrail, 'drop', .78, -1, 16.5, { coreHalf: 14, halfSpan: 28, height: 1.9 });
  addSideHard(southWestReturnTrail, 'logride', .68, 1, 16.0, { coreHalf: 11, halfSpan: 24, height: .85 });
  addSideHard(southEastReturnTrail, 'seesaw', .78, -1, 16.0, { coreHalf: 10, halfSpan: 24 });

  // ==================== INFOGRAPHIC 15-FEATURE EXPANSION ====================
  // Step-Up Jumps, Step-Down Jumps, Rock Gardens, Steep Rock Slab Rollers,
  // Steep Dirt Chutes with Catch Berms, Off-Camber Traverses & Wooden A-Frame Bridges
  // Hard trails (black/pro): committed & A/B main-line features
  addOpt(mainBaseTrail, 'stepup', .455, 1, 14.2, { height: 3.1 });
  addOpt(eastTrail, 'stepup', .31, 1, 16.5, { height: 3.2 });
  addOpt(eastTrail, 'stepdown', .915, -1, 16.0, { height: 2.9 });
  addOpt(shadowTrail, 'chute', .135, 1, 15.0, { height: 2.2 });
  addOpt(shadowTrail, 'rockslab', .765, -1, 15.0, { height: 2.0 });
  addOpt(sunriseTrail, 'stepdown', .20, -1, 15.5, { height: 3.0 });
  addOpt(sunriseTrail, 'rockgarden', .89, 1, 14.5, { height: .72 });
  addOpt(glacierWestTrail, 'stepup', .31, 1, 15.5, { height: 3.0 });
  addOpt(glacierWestTrail, 'rockslab', .61, -1, 15.0, { height: 2.1 });
  addOpt(westCanyonTrail, 'chute', .155, -1, 15.5, { height: 2.25 });
  addOpt(westCanyonTrail, 'offcamber', .76, 1, 14.5, { height: .92 });
  addOpt(glacierEastTrail, 'stepup', .41, 1, 15.5, { height: 3.1 });
  addOpt(glacierEastTrail, 'rockgarden', .525, -1, 14.5, { height: .74 });
  addOpt(eastBluffTrail, 'stepdown', .78, -1, 15.5, { height: 3.0 });
  addOpt(eastBluffTrail, 'chute', .895, 1, 15.0, { height: 2.2 });
  addOpt(nwGlacierTrail, 'rockslab', .805, 1, 15.0, { height: 2.15 });
  addOpt(nwGlacierTrail, 'offcamber', .905, -1, 14.5, { height: .92 });
  addOpt(neBluffTrail, 'stepdown', .45, -1, 15.5, { height: 3.0 });
  addOpt(neBluffTrail, 'rockgarden', .84, 1, 14.5, { height: .72 });
  addOpt(westChuteTrail, 'rockslab', .28, 1, 15.0, { height: 2.0 });
  addOpt(westChuteTrail, 'chute', .86, -1, 15.0, { height: 2.3 });
  addOpt(eastChuteTrail, 'stepup', .22, -1, 15.5, { height: 3.0 });
  addOpt(eastChuteTrail, 'offcamber', .88, 1, 14.5, { height: .92 });

  // Intermediate trails (blue): playful optional A/B & side features
  addSideHard(westTrail, 'aframe', .18, 1, 15.5, { height: 2.35 });
  addSideHard(westTrail, 'offcamber', .89, -1, 14.5, { height: .85 });
  addSideHard(upperCrossTrail, 'aframe', .32, -1, 15.0, { height: 2.25 });
  addSideHard(upperCrossTrail, 'offcamber', .86, 1, 14.5, { height: .82 });
  addSideHard(summitWestTrail, 'rockgarden', .32, 1, 14.5, { height: .68 });
  addSideHard(summitWestTrail, 'aframe', .65, -1, 15.0, { height: 2.25 });
  addSideHard(summitEastTrail, 'rockslab', .30, -1, 15.0, { height: 1.85 });
  addSideHard(summitEastTrail, 'stepup', .62, 1, 15.5, { height: 2.65 });
  addSideHard(eastCrossTrail, 'rockgarden', .22, -1, 14.5, { height: .68 });
  addSideHard(eastCrossTrail, 'aframe', .64, 1, 15.0, { height: 2.25 });
  addSideHard(eastGladeTrail, 'stepdown', .28, -1, 15.5, { height: 2.7 });
  addSideHard(eastGladeTrail, 'chute', .89, 1, 15.0, { height: 2.0 });
  addSideHard(northRidgeTrail, 'stepup', .26, -1, 15.5, { height: 2.7 });
  addSideHard(northRidgeTrail, 'rockslab', .42, 1, 15.0, { height: 1.9 });
  addSideHard(northRidgeTrail, 'offcamber', .70, -1, 14.5, { height: .85 });
  addSideHard(lowerWestCrossTrail, 'rockgarden', .28, 1, 14.5, { height: .68 });
  addSideHard(lowerWestCrossTrail, 'aframe', .82, -1, 15.0, { height: 2.25 });
  addSideHard(lowerEastCrossTrail, 'aframe', .62, 1, 15.0, { height: 2.25 });
  addSideHard(lowerEastCrossTrail, 'offcamber', .82, -1, 14.5, { height: .80 });

  // Easy/flow trails (green): side spurs keeping main green lines smooth & approachable
  addSideHard(crossTrail, 'rockgarden', .40, 1, 14.5, { height: .62 });
  addSideHard(crossTrail, 'aframe', .64, -1, 15.0, { height: 2.2 });
  addSideHard(riverTrail, 'aframe', .58, 1, 15.0, { height: 2.15 });
  addSideHard(alpineTrail, 'offcamber', .39, 1, 14.5, { height: .78 });
  addSideHard(alpineTrail, 'rockslab', .69, -1, 15.0, { height: 1.75 });
  addSideHard(highlandCrossTrail, 'rockgarden', .24, -1, 14.5, { height: .62 });
  addSideHard(highlandCrossTrail, 'aframe', .56, 1, 15.0, { height: 2.15 });
  addSideHard(woodsFlowTrail, 'aframe', .39, 1, 15.0, { height: 2.15 });
  addSideHard(woodsFlowTrail, 'rockgarden', .66, -1, 14.5, { height: .62 });
  addSideHard(southMeadowTrail, 'offcamber', .18, -1, 14.5, { height: .76 });
  addSideHard(southMeadowTrail, 'aframe', .78, 1, 15.0, { height: 2.1 });
  addSideHard(innerWestTrail, 'rockgarden', .22, 1, 14.5, { height: .62 });
  addSideHard(innerWestTrail, 'chute', .78, -1, 15.0, { height: 1.95 });
  addSideHard(innerEastTrail, 'rockslab', .21, 1, 15.0, { height: 1.75 });
  addSideHard(innerEastTrail, 'aframe', .78, -1, 15.0, { height: 2.15 });
  addSideHard(southWestReturnTrail, 'stepup', .53, 1, 15.5, { height: 2.4 });
  addSideHard(southWestReturnTrail, 'offcamber', .82, -1, 14.5, { height: .76 });
  addSideHard(southEastReturnTrail, 'aframe', .30, 1, 15.0, { height: 2.15 });
  addSideHard(southEastReturnTrail, 'stepdown', .63, -1, 15.5, { height: 2.45 });

  // Hoisted trail feature specs so the 2D OBB layout pass prevents ALL overlaps across every feature type
  const wallrides: Array<{ trail: BuiltTrail; frac: number; side: 1 | -1; span: number; height: number }> = [
    { trail: mainBaseTrail, frac: .245, side: 1, span: 36, height: 3.8 },
    { trail: mainBaseTrail, frac: .60, side: -1, span: 32, height: 3.6 },
    { trail: mainBaseTrail, frac: .865, side: 1, span: 32, height: 3.6 },
    { trail: westTrail, frac: .37, side: 1, span: 32, height: 3.7 },
    { trail: westTrail, frac: .785, side: -1, span: 34, height: 3.9 },
    { trail: eastTrail, frac: .545, side: 1, span: 38, height: 4.1 },
    { trail: eastTrail, frac: .795, side: -1, span: 34, height: 3.8 },
    { trail: alpineTrail, frac: .88, side: -1, span: 30, height: 3.5 },
    { trail: shadowTrail, frac: .34, side: -1, span: 34, height: 3.8 },
    { trail: shadowTrail, frac: .73, side: -1, span: 32, height: 3.7 },
    { trail: sunriseTrail, frac: .22, side: 1, span: 34, height: 3.9 },
    { trail: sunriseTrail, frac: .59, side: -1, span: 32, height: 3.7 },
    { trail: glacierWestTrail, frac: .56, side: 1, span: 34, height: 3.8 },
    { trail: glacierWestTrail, frac: .70, side: -1, span: 36, height: 4.0 },
    { trail: westCanyonTrail, frac: .37, side: -1, span: 32, height: 3.8 },
    { trail: westCanyonTrail, frac: .865, side: 1, span: 32, height: 3.7 },
    { trail: glacierEastTrail, frac: .49, side: -1, span: 34, height: 3.8 },
    { trail: glacierEastTrail, frac: .70, side: 1, span: 36, height: 4.0 },
    { trail: eastBluffTrail, frac: .50, side: 1, span: 34, height: 3.9 },
    { trail: eastBluffTrail, frac: .835, side: -1, span: 32, height: 3.8 },
    { trail: eastGladeTrail, frac: .73, side: 1, span: 32, height: 3.7 },
    { trail: nwGlacierTrail, frac: .40, side: 1, span: 34, height: 3.9 },
    { trail: nwGlacierTrail, frac: .85, side: -1, span: 32, height: 3.8 },
    { trail: neBluffTrail, frac: .59, side: -1, span: 34, height: 3.9 },
    { trail: westChuteTrail, frac: .44, side: 1, span: 32, height: 3.7 },
    { trail: eastChuteTrail, frac: .69, side: 1, span: 34, height: 3.8 },
    { trail: innerEastTrail, frac: .44, side: -1, span: 32, height: 3.7 },
    // Expanded timber berms across remaining trails
    { trail: mainBaseTrail, frac: .105, side: 1, span: 28, height: 3.4 },
    { trail: riverTrail, frac: .29, side: -1, span: 28, height: 3.2 },
    { trail: crossTrail, frac: .45, side: 1, span: 28, height: 3.3 },
    { trail: skillsAccessTrail, frac: .60, side: -1, span: 28, height: 3.2 },
    { trail: upperCrossTrail, frac: .58, side: -1, span: 28, height: 3.3 },
    { trail: summitWestTrail, frac: .42, side: 1, span: 30, height: 3.5 },
    { trail: summitEastTrail, frac: .42, side: 1, span: 30, height: 3.5 },
    { trail: highlandCrossTrail, frac: .48, side: 1, span: 28, height: 3.3 },
    { trail: eastCrossTrail, frac: .72, side: -1, span: 28, height: 3.3 },
    { trail: woodsFlowTrail, frac: .64, side: 1, span: 30, height: 3.4 },
    { trail: southMeadowTrail, frac: .70, side: -1, span: 28, height: 3.2 },
    { trail: northRidgeTrail, frac: .50, side: -1, span: 30, height: 3.5 },
    { trail: lowerWestCrossTrail, frac: .62, side: 1, span: 28, height: 3.4 },
    { trail: lowerEastCrossTrail, frac: .72, side: 1, span: 28, height: 3.4 },
    { trail: southWestReturnTrail, frac: .46, side: -1, span: 28, height: 3.2 },
    { trail: southEastReturnTrail, frac: .60, side: 1, span: 28, height: 3.2 },
    { trail: innerWestTrail, frac: .42, side: 1, span: 28, height: 3.3 },
    { trail: upperWestCrossTrail, frac: .56, side: 1, span: 28, height: 3.2 },
    { trail: upperEastCrossTrail, frac: .34, side: -1, span: 28, height: 3.2 },
  ];

  // Curved Timber Whale-Tail Booters (Main Ridge, East Bowl, Sunrise Glade, Glacier West, Sunset Bluff, NE Ridge & Maple Couloir)
  const whaleTailSpecs: Array<{ tr: BuiltTrail; lipFrac: number; rampLen: number }> = [
    { tr: mainBaseTrail, lipFrac: .158, rampLen: 13 },
    { tr: eastTrail, lipFrac: .13, rampLen: 13 },
    { tr: sunriseTrail, lipFrac: .16, rampLen: 13 },
    { tr: glacierWestTrail, lipFrac: .50, rampLen: 13 },
    { tr: eastBluffTrail, lipFrac: .15, rampLen: 13 },
    { tr: neBluffTrail, lipFrac: .15, rampLen: 13 },
    { tr: eastChuteTrail, lipFrac: .31, rampLen: 13 },
  ];

  const trailAFrameSpecs: Array<{ tr: BuiltTrail; frac: number; halfSpan: number }> = [
    { tr: crossTrail, frac: .86, halfSpan: 9.0 },
    { tr: upperCrossTrail, frac: .24, halfSpan: 9.0 },
    { tr: highlandCrossTrail, frac: .28, halfSpan: 9.0 },
    { tr: eastCrossTrail, frac: .70, halfSpan: 9.0 },
    { tr: upperWestCrossTrail, frac: .62, halfSpan: 9.0 },
    { tr: upperEastCrossTrail, frac: .32, halfSpan: 9.0 },
    { tr: lowerEastCrossTrail, frac: .75, halfSpan: 9.0 },
  ];

  const boostStripSpecs: Array<{ id: string; name: string; tr: BuiltTrail; frac: number }> = [
    { id: 'pad_ridge', name: 'RIDGE BOOST STRIP', tr: mainBaseTrail, frac: .235 },
    { id: 'pad_main_jump', name: 'CANYON RUN-IN BOOST', tr: mainBaseTrail, frac: .615 },
    { id: 'pad_east_jump', name: 'KOMOREBI 4-PACK BOOST', tr: eastTrail, frac: .30 },
    { id: 'pad_east_gap', name: 'EAST CANYON BOOST', tr: eastTrail, frac: .64 },
    { id: 'pad_west_cedar', name: 'CEDAR EXPRESS BOOST', tr: westTrail, frac: .23 },
    { id: 'pad_glacier', name: 'GLACIER BOWL BOOST', tr: glacierWestTrail, frac: .33 },
    { id: 'pad_glacier_gap', name: 'GLACIER GAP BOOST', tr: glacierWestTrail, frac: .66 },
    { id: 'pad_sunrise', name: 'SUNRISE GLADE BOOST', tr: sunriseTrail, frac: .43 },
    { id: 'pad_canyon', name: 'WEST CANYON BOOST', tr: westCanyonTrail, frac: .21 },
    { id: 'pad_canyon_low', name: 'CANYON GORGE BOOST', tr: westCanyonTrail, frac: .62 },
    { id: 'pad_glacier_e', name: 'EAST PEAK BOOST', tr: glacierEastTrail, frac: .69 },
    { id: 'pad_bluff', name: 'SUNSET BLUFF BOOST', tr: eastBluffTrail, frac: .38 },
    { id: 'pad_nw', name: 'NORTHWEST CHUTE BOOST', tr: nwGlacierTrail, frac: .41 },
    { id: 'pad_ne', name: 'NORTHEAST RIDGE BOOST', tr: neBluffTrail, frac: .48 },
    { id: 'pad_shadow', name: 'SHADOW PINE BOOST', tr: shadowTrail, frac: .63 },
    { id: 'pad_wchute', name: 'PINE CREEK BOOST', tr: westChuteTrail, frac: .58 },
    { id: 'pad_echute', name: 'MAPLE COULOIR BOOST', tr: eastChuteTrail, frac: .58 },
    { id: 'pad_alpine', name: 'ALPINE CREST BOOST', tr: alpineTrail, frac: .34 },
    { id: 'pad_woods', name: 'WOODS FLOW BOOST', tr: woodsFlowTrail, frac: .58 },
    { id: 'pad_valley', name: 'VALLEY SPRINT BOOST', tr: southEastReturnTrail, frac: .62 },
    // Expanded speed boosts giving every trail extra flow momentum
    { id: 'pad_summit_roll', name: 'SUMMIT ROLL-IN BOOST', tr: mainBaseTrail, frac: .092 },
    { id: 'pad_cross', name: 'VALLEY TRAVERSE BOOST', tr: crossTrail, frac: .32 },
    { id: 'pad_river', name: 'RIVERSIDE BOOST', tr: riverTrail, frac: .48 },
    { id: 'pad_skills_acc', name: 'SKILLS ACCESS BOOST', tr: skillsAccessTrail, frac: .34 },
    { id: 'pad_upper_cross', name: 'UPPER TIMBER BOOST', tr: upperCrossTrail, frac: .34 },
    { id: 'pad_summit_w', name: 'SUMMIT WEST BOOST', tr: summitWestTrail, frac: .48 },
    { id: 'pad_summit_e', name: 'SUMMIT EAST BOOST', tr: summitEastTrail, frac: .34 },
    { id: 'pad_highland', name: 'HIGHLAND BOOST', tr: highlandCrossTrail, frac: .60 },
    { id: 'pad_east_cross', name: 'EAST BOWL BOOST', tr: eastCrossTrail, frac: .58 },
    { id: 'pad_east_glade', name: 'EAST GLADE BOOST', tr: eastGladeTrail, frac: .26 },
    { id: 'pad_meadow', name: 'SOUTH MEADOW BOOST', tr: southMeadowTrail, frac: .76 },
    { id: 'pad_north_ridge', name: 'NORTH PEAK BOOST', tr: northRidgeTrail, frac: .34 },
    { id: 'pad_inner_w', name: 'HIDDEN HOLLOW BOOST', tr: innerWestTrail, frac: .22 },
    { id: 'pad_inner_e', name: 'FERN VALLEY BOOST', tr: innerEastTrail, frac: .72 },
    { id: 'pad_uw_cross', name: 'ALPINE WEST BOOST', tr: upperWestCrossTrail, frac: .34 },
    { id: 'pad_ue_cross', name: 'ALPINE EAST BOOST', tr: upperEastCrossTrail, frac: .42 },
    { id: 'pad_lw_cross', name: 'CANYON WEST BOOST', tr: lowerWestCrossTrail, frac: .26 },
    { id: 'pad_le_cross', name: 'GLADE EAST BOOST', tr: lowerEastCrossTrail, frac: .62 },
    { id: 'pad_sw_return', name: 'WEST VALLEY BOOST', tr: southWestReturnTrail, frac: .55 },
  ];

  // ==================== GUARANTEED CLEAR 2D OBB PLACEMENT (ZERO OVERLAPS & ALL 15 FEATURES + WALLRIDE PER TRAIL) ====================
  const ALL_OPT_KINDS: OptionalFeatureKind[] = [
    'drop', 'gap', 'skinny', 'logride', 'skybridge', 'seesaw', 'rocksteps', 'sharkfin',
    'stepup', 'stepdown', 'rockgarden', 'rockslab', 'chute', 'offcamber', 'aframe',
  ];
  type FeatureOBB = {
    cx: number;
    cz: number;
    tx: number;
    tz: number;
    rx: number;
    rz: number;
    halfW: number;
    halfL: number;
  };
  const obbFromTrail = (tr: BuiltTrail, frac: number, latOff: number, halfW: number, halfL: number): FeatureOBB => {
    const idx = THREE.MathUtils.clamp(Math.round(frac * tr.count), 0, tr.count);
    const c = tr.centers[idx], t = tr.tangents[idx], r = tr.rights[idx];
    return {
      cx: c.x + r.x * latOff,
      cz: c.z + r.z * latOff,
      tx: t.x,
      tz: t.z,
      rx: r.x,
      rz: r.z,
      halfW,
      halfL,
    };
  };
  const obbsOverlap = (a: FeatureOBB, b: FeatureOBB, padW = 0, padL = 0): boolean => {
    const dx = b.cx - a.cx, dz = b.cz - a.cz;
    const aw = a.halfW + padW * 0.5, al = a.halfL + padL * 0.5;
    const bw = b.halfW + padW * 0.5, bl = b.halfL + padL * 0.5;
    // Fast bounding-circle reject before exact 4-axis SAT
    const maxR = Math.hypot(aw, al) + Math.hypot(bw, bl);
    if (dx * dx + dz * dz >= maxR * maxR) return false;
    // Axis 1: a.r
    const pAR = Math.abs(dx * a.rx + dz * a.rz);
    const rBAR = bw * Math.abs(b.rx * a.rx + b.rz * a.rz) + bl * Math.abs(b.tx * a.rx + b.tz * a.rz);
    if (pAR >= aw + rBAR) return false;
    // Axis 2: a.t
    const pAT = Math.abs(dx * a.tx + dz * a.tz);
    const rBAT = bw * Math.abs(b.rx * a.tx + b.rz * a.tz) + bl * Math.abs(b.tx * a.tx + b.tz * a.tz);
    if (pAT >= al + rBAT) return false;
    // Axis 3: b.r
    const pBR = Math.abs(dx * b.rx + dz * b.rz);
    const rABR = aw * Math.abs(a.rx * b.rx + a.rz * b.rz) + al * Math.abs(a.tx * b.rx + a.tz * b.rz);
    if (pBR >= bw + rABR) return false;
    // Axis 4: b.t
    const pBT = Math.abs(dx * b.tx + dz * b.tz);
    const rABT = aw * Math.abs(a.rx * b.tx + a.rz * b.tz) + al * Math.abs(a.tx * b.tx + a.tz * b.tz);
    if (pBT >= bl + rABT) return false;
    return true;
  };
  const featureBoxSize = (
    kind: OptionalFeatureKind,
    opt?: { gapLen?: number; lipLen?: number; landLen?: number },
  ): { halfW: number; halfL: number } => {
    switch (kind) {
      case 'gap':
        return {
          halfW: 5.4,
          halfL: Math.max(12.5, opt?.gapLen != null ? opt.gapLen * 0.5 + Math.max(opt.lipLen ?? 12, opt.landLen ?? 11) * 0.65 : 18.0),
        };
      case 'skybridge': return { halfW: 3.4, halfL: 21.0 };
      case 'chute': return { halfW: 5.2, halfL: 16.5 };
      case 'offcamber': return { halfW: 4.8, halfL: 16.5 };
      case 'stepup': return { halfW: 4.8, halfL: 14.5 };
      case 'stepdown': return { halfW: 4.8, halfL: 14.5 };
      case 'rockslab': return { halfW: 4.4, halfL: 14.0 };
      case 'aframe': return { halfW: 3.2, halfL: 12.5 };
      case 'rockgarden': return { halfW: 4.4, halfL: 12.5 };
      case 'logride': return { halfW: 2.8, halfL: 12.0 };
      case 'rocksteps': return { halfW: 3.8, halfL: 11.5 };
      case 'sharkfin': return { halfW: 4.2, halfL: 11.5 };
      case 'drop': return { halfW: 4.0, halfL: 9.5 };
      case 'skinny': return { halfW: 2.8, halfL: 9.5 };
      case 'seesaw': return { halfW: 2.8, halfL: 8.5 };
    }
  };
  const optMainLat = (opt: OptionalFeature): number => (
    opt.kind === 'sharkfin'
      ? (opt.hardOnSide ? opt.sideOffset : -opt.bSide * 1.85)
      : opt.sideOffset
  );
  const optOBB = (opt: OptionalFeature): FeatureOBB => {
    const sz = featureBoxSize(opt.kind, opt);
    return obbFromTrail(opt.trail, opt.frac, optMainLat(opt), sz.halfW, sz.halfL);
  };
  const wallrideOBB = (wr: { trail: BuiltTrail; frac: number; side: 1 | -1; span: number }): FeatureOBB => (
    obbFromTrail(wr.trail, wr.frac, wr.side * 5.2, 5.6, wr.span * 0.50 + 2.0)
  );
  const whaleTailOBB = (wt: { tr: BuiltTrail; lipFrac: number; rampLen: number }): FeatureOBB => (
    obbFromTrail(wt.tr, Math.max(0.01, wt.lipFrac - (wt.rampLen * 0.32) / wt.tr.length), 0, 4.5, 15.5)
  );
  const speedPadOBB = (sp: { tr: BuiltTrail; frac: number }): FeatureOBB => (
    obbFromTrail(sp.tr, sp.frac, 0, 3.0, 6.5)
  );
  const featureBlockedAt = (wx: number, wz: number): boolean => {
    // Keep clear of Skills Park, Base Camp, and the river bridge corridor
    if (wx > 236 && wx < 414 && wz > -1638 && wz < -1422) return true;
    if (Math.abs(wx) < 116 && wz > -2042 && wz < -1798) return true;
    if (Math.abs(wz + 1740) < 28 && Math.abs(wx) < 1160) return true;
    return false;
  };
  const featureBlockedOBB = (obb: FeatureOBB): boolean => {
    if (featureBlockedAt(obb.cx, obb.cz)) return true;
    const tx = obb.tx * obb.halfL, tz = obb.tz * obb.halfL;
    const rx = obb.rx * obb.halfW, rz = obb.rz * obb.halfW;
    return featureBlockedAt(obb.cx + tx + rx, obb.cz + tz + rz)
      || featureBlockedAt(obb.cx + tx - rx, obb.cz + tz - rz)
      || featureBlockedAt(obb.cx - tx + rx, obb.cz - tz + rz)
      || featureBlockedAt(obb.cx - tx - rx, obb.cz - tz - rz);
  };
  const minDistToOtherTrails = (owner: BuiltTrail, wx: number, wz: number): number => {
    let bestSq = Infinity;
    for (let ti = 0; ti < trails.length; ti++) {
      const other = trails[ti];
      if (other === owner) continue;
      const cs = other.centers;
      for (let k = 0; k <= other.count; k += 4) {
        const dx = wx - cs[k].x, dz = wz - cs[k].z;
        const dSq = dx * dx + dz * dz;
        if (dSq < bestSq) bestSq = dSq;
      }
    }
    return Math.sqrt(bestSq);
  };
  const minDistToOtherTrailsOBB = (owner: BuiltTrail, obb: FeatureOBB): number => {
    const tx = obb.tx * obb.halfL, tz = obb.tz * obb.halfL;
    const rx = obb.rx * obb.halfW, rz = obb.rz * obb.halfW;
    return Math.min(
      minDistToOtherTrails(owner, obb.cx, obb.cz),
      minDistToOtherTrails(owner, obb.cx + tx, obb.cz + tz),
      minDistToOtherTrails(owner, obb.cx - tx, obb.cz - tz),
      minDistToOtherTrails(owner, obb.cx + tx + rx, obb.cz + tz + rz),
      minDistToOtherTrails(owner, obb.cx + tx - rx, obb.cz + tz - rz),
      minDistToOtherTrails(owner, obb.cx - tx + rx, obb.cz - tz + rz),
      minDistToOtherTrails(owner, obb.cx - tx - rx, obb.cz - tz - rz),
    );
  };

  // Global collision list covering ALL features across ALL 34 trails
  const allPlacedBoxes: FeatureOBB[] = [];
  const OBB_PAD_W = 5.2;
  const OBB_PAD_L = 7.2;
  const overlapsAnyPlaced = (box: FeatureOBB, padW = OBB_PAD_W, padL = OBB_PAD_L): boolean => {
    for (let i = 0; i < allPlacedBoxes.length; i++) {
      if (obbsOverlap(box, allPlacedBoxes[i], padW, padL)) return true;
    }
    return false;
  };

  // Phase 1: Register fixed anchors (whale-tails, trail A-frames, trail bridges, main-line optFeatures & B-line bypasses)
  for (const wt of whaleTailSpecs) allPlacedBoxes.push(whaleTailOBB(wt));
  for (const af of trailAFrameSpecs) allPlacedBoxes.push(obbFromTrail(af.tr, af.frac, 0, 3.5, af.halfSpan + 2.5));
  const internalTrailBridgeSpecs: Array<{ tr: BuiltTrail; frac: number; halfW: number; halfL: number }> = [
    { tr: westTrail, frac: .415, halfW: 3.5, halfL: 12 },
    { tr: westTrail, frac: .51, halfW: 3.2, halfL: 10 },
    { tr: riverTrail, frac: .538, halfW: 2.8, halfL: 9 },
    { tr: eastBluffTrail, frac: .73, halfW: 3.5, halfL: 12 },
    { tr: woodsFlowTrail, frac: .42, halfW: 3.5, halfL: 12 },
    { tr: neBluffTrail, frac: .81, halfW: 3.5, halfL: 12 },
    { tr: innerWestTrail, frac: .56, halfW: 3.5, halfL: 12 },
    { tr: lowerWestCrossTrail, frac: .35, halfW: 2.8, halfL: 9 },
  ];
  for (const br of internalTrailBridgeSpecs) allPlacedBoxes.push(obbFromTrail(br.tr, br.frac, 0, br.halfW, br.halfL));
  for (const opt of optionalFeatures) {
    if (opt.hardOnSide) continue;
    allPlacedBoxes.push(optOBB(opt));
    if (opt.hasBypass) {
      allPlacedBoxes.push(obbFromTrail(opt.trail, opt.frac, opt.bOffset, 4.4, Math.max(12, opt.coreHalf * 0.72)));
    }
  }

  // Phase 2: Validate & relocate any wallride overlapping fixed anchors or earlier wallrides
  for (const wr of wallrides) {
    const origBox = wallrideOBB(wr);
    if (!featureBlockedOBB(origBox) && !overlapsAnyPlaced(origBox)) {
      allPlacedBoxes.push(origBox);
      continue;
    }
    const origFrac = wr.frac;
    const sides: Array<1 | -1> = [wr.side, (wr.side === 1 ? -1 : 1)];
    let found = false;
    let bestFrac = wr.frac;
    let bestSide: 1 | -1 = wr.side;
    let bestCost = Infinity;
    for (let frac = 0.08; frac <= 0.921; frac += 0.015) {
      for (const side of sides) {
        const cand = obbFromTrail(wr.trail, frac, side * 5.2, 5.6, wr.span * 0.50 + 2.0);
        if (featureBlockedOBB(cand)) continue;
        if (overlapsAnyPlaced(cand)) continue;
        const otherD = minDistToOtherTrailsOBB(wr.trail, cand);
        const cost = Math.abs(frac - origFrac) + (side === wr.side ? 0 : 0.04) + (otherD < 10 ? 0.5 : 0);
        if (cost < bestCost) {
          bestCost = cost;
          bestFrac = frac;
          bestSide = side;
          found = true;
        }
      }
    }
    if (!found) {
      // Relax padding slightly before giving up so wallride still lands clear of other geometry
      for (let frac = 0.08; frac <= 0.921; frac += 0.015) {
        for (const side of sides) {
          const cand = obbFromTrail(wr.trail, frac, side * 5.2, 5.6, wr.span * 0.50 + 2.0);
          if (featureBlockedOBB(cand)) continue;
          if (overlapsAnyPlaced(cand, 2.0, 2.5)) continue;
          const cost = Math.abs(frac - origFrac) + (side === wr.side ? 0 : 0.04);
          if (cost < bestCost) {
            bestCost = cost;
            bestFrac = frac;
            bestSide = side;
            found = true;
          }
        }
      }
    }
    wr.frac = bestFrac;
    wr.side = bestSide;
    allPlacedBoxes.push(wallrideOBB(wr));
  }

  // Phase 3: Validate & relocate any speed boost pad overlapping anchors, wallrides, or earlier pads
  for (const sp of boostStripSpecs) {
    const origBox = speedPadOBB(sp);
    if (!featureBlockedOBB(origBox) && !overlapsAnyPlaced(origBox)) {
      allPlacedBoxes.push(origBox);
      continue;
    }
    const origFrac = sp.frac;
    let bestFrac = sp.frac;
    let bestCost = Infinity;
    for (let frac = 0.08; frac <= 0.921; frac += 0.015) {
      const cand = obbFromTrail(sp.tr, frac, 0, 3.0, 6.5);
      if (featureBlockedOBB(cand) || overlapsAnyPlaced(cand)) continue;
      const cost = Math.abs(frac - origFrac);
      if (cost < bestCost) {
        bestCost = cost;
        bestFrac = frac;
      }
    }
    if (bestCost === Infinity) {
      for (let frac = 0.08; frac <= 0.921; frac += 0.015) {
        const cand = obbFromTrail(sp.tr, frac, 0, 3.0, 6.5);
        if (featureBlockedOBB(cand) || overlapsAnyPlaced(cand, 2.0, 2.5)) continue;
        const cost = Math.abs(frac - origFrac);
        if (cost < bestCost) {
          bestCost = cost;
          bestFrac = frac;
        }
      }
    }
    sp.frac = bestFrac;
    allPlacedBoxes.push(speedPadOBB(sp));
  }

  const pickClearSideSlot = (
    tr: BuiltTrail,
    kind: OptionalFeatureKind,
    preferredOffset: number,
    optSize?: { gapLen?: number; lipLen?: number; landLen?: number },
  ): { frac: number; side: 1 | -1; offset: number; obb: FeatureOBB } => {
    const sz = featureBoxSize(kind, optSize);
    const baseLane = Math.max(15.0, Math.min(preferredOffset, 16.5));
    const lanes = [baseLane, 25.0, 34.5, 43.5];
    const step = tr.length < 520 ? 0.018 : 0.022;
    const preferRight = tr.optFeatures.filter(o => o.bSide === 1).length <= tr.optFeatures.filter(o => o.bSide === -1).length;
    const sideOrder: Array<1 | -1> = preferRight ? [1, -1] : [-1, 1];

    let foundClear = false;
    let bestScore = -1e9;
    let bestFrac = 0.5;
    let bestSide: 1 | -1 = 1;
    let bestOffset = baseLane;
    let bestOBB: FeatureOBB = obbFromTrail(tr, 0.5, baseLane, sz.halfW, sz.halfL);

    for (let li = 0; li < lanes.length; li++) {
      const offset = lanes[li];
      const lanePenalty = li === 0 ? 0 : li === 1 ? 16 : li === 2 ? 34 : 56;
      for (let frac = 0.07; frac <= 0.931; frac += step) {
        const s = tr.length * frac;
        for (const side of sideOrder) {
          const cand = obbFromTrail(tr, frac, side * offset, sz.halfW, sz.halfL);
          if (featureBlockedOBB(cand)) continue;
          if (overlapsAnyPlaced(cand)) continue;
          const otherD = minDistToOtherTrailsOBB(tr, cand);
          if (otherD < 13) continue;

          let minSameSide = tr.length;
          let minAny = tr.length;
          for (let oi = 0; oi < tr.optFeatures.length; oi++) {
            const other = tr.optFeatures[oi];
            const ds = Math.abs(s - other.centerS);
            if (ds < minAny) minAny = ds;
            if (other.hardOnSide && other.bSide === side) {
              if (ds < minSameSide) minSameSide = ds;
            }
          }
          let score = Math.min(minSameSide, 110) * 1.4 + Math.min(minAny, 60) * 0.4 + Math.min(otherD, 36) * 0.9 - lanePenalty;
          if (frac < 0.10 || frac > 0.90) score -= 18;
          if (score > bestScore) {
            bestScore = score;
            bestFrac = frac;
            bestSide = side;
            bestOffset = offset;
            bestOBB = cand;
            foundClear = true;
          }
        }
      }
      // Take the closest lane that yields a 100% overlap-free, trail-clear placement
      if (foundClear) return { frac: bestFrac, side: bestSide, offset: bestOffset, obb: bestOBB };
    }

    // Fallback with relaxed padding if a very tight trail had zero slots on strict padding
    for (let li = 0; li < lanes.length; li++) {
      const offset = lanes[li];
      for (let frac = 0.06; frac <= 0.941; frac += 0.015) {
        for (const side of sideOrder) {
          const cand = obbFromTrail(tr, frac, side * offset, sz.halfW, sz.halfL);
          if (featureBlockedOBB(cand)) continue;
          if (overlapsAnyPlaced(cand, 2.0, 2.5)) continue;
          const otherD = minDistToOtherTrailsOBB(tr, cand);
          const score = Math.min(otherD, 30) - li * 12;
          if (score > bestScore) {
            bestScore = score;
            bestFrac = frac;
            bestSide = side;
            bestOffset = offset;
            bestOBB = cand;
            foundClear = true;
          }
        }
      }
      if (foundClear) return { frac: bestFrac, side: bestSide, offset: bestOffset, obb: bestOBB };
    }
    return { frac: bestFrac, side: bestSide, offset: bestOffset, obb: bestOBB };
  };

  // Phase 4: Keep non-overlapping existing hardOnSide features locked, relocate any that overlap ANY feature or trail
  const sideToRelocate: OptionalFeature[] = [];
  for (const tr of trails) {
    for (let oi = tr.optFeatures.length - 1; oi >= 0; oi--) {
      const opt = tr.optFeatures[oi];
      if (!opt.hardOnSide) continue;
      const box = optOBB(opt);
      const otherD = minDistToOtherTrailsOBB(tr, box);
      if (!featureBlockedOBB(box) && otherD >= 13 && !overlapsAnyPlaced(box)) {
        allPlacedBoxes.push(box);
      } else {
        tr.optFeatures.splice(oi, 1);
        const gi = optionalFeatures.indexOf(opt);
        if (gi !== -1) optionalFeatures.splice(gi, 1);
        sideToRelocate.push(opt);
      }
    }
  }
  for (const opt of sideToRelocate) {
    const slot = pickClearSideSlot(opt.trail, opt.kind, Math.abs(opt.sideOffset) || 15.5, opt);
    const placed = addSideHard(opt.trail, opt.kind, slot.frac, slot.side, slot.offset, {
      coreHalf: opt.coreHalf,
      halfSpan: opt.halfSpan,
      height: opt.height,
      lipLen: opt.lipLen,
      gapLen: opt.gapLen,
      landLen: opt.landLen,
      aHalfW: opt.aHalfW,
    });
    allPlacedBoxes.push(optOBB(placed));
  }

  // Phase 5: Fill every missing feature kind on every single trail so all 34 trails contain >= 1 of all 15 features
  for (const tr of trails) {
    const present = new Set<OptionalFeatureKind>();
    for (const opt of tr.optFeatures) present.add(opt.kind);
    const compact = tr.length < 760;
    for (const kind of ALL_OPT_KINDS) {
      if (present.has(kind)) continue;
      const opts: OptParams = compact
        ? {
            coreHalf: kind === 'skybridge' ? 14 : kind === 'gap' ? 16 : 9,
            halfSpan: kind === 'skybridge' ? 28 : kind === 'gap' ? 30 : 22,
          }
        : {};
      if (kind === 'gap' && compact) {
        opts.lipLen = 10;
        opts.gapLen = 12;
        opts.landLen = 9;
        opts.height = 2.6;
      }
      const slot = pickClearSideSlot(tr, kind, compact ? 15.0 : 15.5, opts);
      const placed = addSideHard(tr, kind, slot.frac, slot.side, slot.offset, opts);
      allPlacedBoxes.push(optOBB(placed));
      present.add(kind);
    }
  }

  // Prevent same-side neighboring transitions from colliding while keeping main-line bypasses long, sweeping & high-speed
  for (const tr of trails) {
    if (tr.optFeatures.length < 2) continue;
    for (const side of [-1, 1] as const) {
      const lane = tr.optFeatures
        .filter(o => (o.hasBypass || o.hardOnSide) && o.bSide === side)
        .sort((a, b) => a.centerS - b.centerS);
      for (let i = 0; i < lane.length - 1; i++) {
        const a = lane[i], b = lane[i + 1];
        const minGap = 6;
        const available = (b.centerS - a.centerS) - minGap;
        if (a.halfSpan + b.halfSpan <= available) continue;
        // Let side spurs yield transition length before ever shortening a main-line bypass
        if (!a.hardOnSide && b.hardOnSide) {
          const maxB = Math.max(b.coreHalf + 18, available - a.halfSpan);
          b.halfSpan = Math.min(b.halfSpan, maxB);
        } else if (a.hardOnSide && !b.hardOnSide) {
          const maxA = Math.max(a.coreHalf + 18, available - b.halfSpan);
          a.halfSpan = Math.min(a.halfSpan, maxA);
        }
        if (a.halfSpan + b.halfSpan > available) {
          const minA = a.coreHalf + (a.hardOnSide ? 18 : 34);
          const minB = b.coreHalf + (b.hardOnSide ? 18 : 34);
          const surplus = Math.max(0, available - minA - minB);
          const wantA = Math.max(1, a.halfSpan - minA);
          const wantB = Math.max(1, b.halfSpan - minB);
          const shareA = surplus * (wantA / (wantA + wantB));
          a.halfSpan = Math.min(a.halfSpan, Math.max(a.coreHalf + (a.hardOnSide ? 14 : 26), minA + shareA));
          b.halfSpan = Math.min(b.halfSpan, Math.max(b.coreHalf + (b.hardOnSide ? 14 : 26), minB + (surplus - shareA)));
        }
      }
    }
  }

  // 17 Bridges, Wallrides, Wooden Drops, Rock Slabs & Armored Rock Gardens
  const bridgeZ = -1740;
  const bridgeHalfW = 5.2;
  const bridgeHalfL = 16;
  const bridgeDeckY = 12.2;

  function onRiverBridge(x: number, z: number): boolean {
    if (Math.abs(z - bridgeZ) > bridgeHalfL) return false;
    for (const bx of bridgeXs) if (Math.abs(x - bx) <= bridgeHalfW) return true;
    return false;
  }

  const westBridge2Pt = westTrail.centers[Math.floor(westTrail.count * .415)];
  const westBridge2Tan = westTrail.tangents[Math.floor(westTrail.count * .415)];
  const westTimberPt = westTrail.centers[Math.floor(westTrail.count * .51)];
  const westTimberTan = westTrail.tangents[Math.floor(westTrail.count * .51)];
  const riverSkinnyPt = riverTrail.centers[Math.floor(riverTrail.count * .538)];
  const riverSkinnyTan = riverTrail.tangents[Math.floor(riverTrail.count * .538)];
  const eastBluffBridgePt = eastBluffTrail.centers[Math.floor(eastBluffTrail.count * .73)];
  const eastBluffBridgeTan = eastBluffTrail.tangents[Math.floor(eastBluffTrail.count * .73)];
  const woodsBridgePt = woodsFlowTrail.centers[Math.floor(woodsFlowTrail.count * .42)];
  const woodsBridgeTan = woodsFlowTrail.tangents[Math.floor(woodsFlowTrail.count * .42)];
  const neBluffBridgePt = neBluffTrail.centers[Math.floor(neBluffTrail.count * .81)];
  const neBluffBridgeTan = neBluffTrail.tangents[Math.floor(neBluffTrail.count * .81)];
  const innerWestBridgePt = innerWestTrail.centers[Math.floor(innerWestTrail.count * .56)];
  const innerWestBridgeTan = innerWestTrail.tangents[Math.floor(innerWestTrail.count * .56)];
  const lowerWestSkinnyPt = lowerWestCrossTrail.centers[Math.floor(lowerWestCrossTrail.count * .35)];
  const lowerWestSkinnyTan = lowerWestCrossTrail.tangents[Math.floor(lowerWestCrossTrail.count * .35)];

  // (wallrides hoisted above the 2D OBB layout pass)

  // Armored Rock Gardens (embedded keystone bumps in height() + visual stone cobbles)
  const rockGardenCenters = [
    { trail: mainBaseTrail, frac: .35, len: 24 },
    { trail: westTrail, frac: .63, len: 22 },
    { trail: crossTrail, frac: .40, len: 20 },
    { trail: shadowTrail, frac: .15, len: 24 },
    { trail: shadowTrail, frac: .53, len: 22 },
    { trail: upperCrossTrail, frac: .85, len: 20 },
    { trail: glacierWestTrail, frac: .60, len: 24 },
    { trail: westCanyonTrail, frac: .33, len: 24 },
    { trail: westCanyonTrail, frac: .46, len: 22 },
    { trail: eastBluffTrail, frac: .21, len: 24 },
    { trail: eastGladeTrail, frac: .50, len: 22 },
    { trail: nwGlacierTrail, frac: .51, len: 22 },
    { trail: neBluffTrail, frac: .26, len: 24 },
    { trail: neBluffTrail, frac: .60, len: 22 },
    { trail: westChuteTrail, frac: .57, len: 22 },
    { trail: eastChuteTrail, frac: .55, len: 22 },
    { trail: innerWestTrail, frac: .43, len: 22 },
    // Additional armored rock gardens across hard & intermediate trails
    { trail: mainBaseTrail, frac: .748, len: 20 },
    { trail: eastTrail, frac: .64, len: 22 },
    { trail: sunriseTrail, frac: .60, len: 22 },
    { trail: glacierEastTrail, frac: .59, len: 22 },
    { trail: summitWestTrail, frac: .62, len: 20 },
    { trail: summitEastTrail, frac: .58, len: 20 },
    { trail: northRidgeTrail, frac: .64, len: 22 },
    { trail: lowerWestCrossTrail, frac: .78, len: 20 },
    { trail: lowerEastCrossTrail, frac: .40, len: 20 },
    { trail: eastCrossTrail, frac: .80, len: 20 },
  ];

  const MAX_NEAR = 4;
  const _nearTrailIdx = new Int32Array(MAX_NEAR);
  const _nearSampleIdx = new Int32Array(MAX_NEAR);
  const _nearDistSq = new Float64Array(MAX_NEAR);
  const _nearDist = new Float64Array(MAX_NEAR);
  let _nearCount = 0;

  function queryNearestTrails(x: number, z: number): number {
    const bx = Math.floor(x / trailBucket), bz = Math.floor(z / trailBucket);
    _nearCount = 0;
    for (let m = 0; m < MAX_NEAR; m++) {
      _nearTrailIdx[m] = -1;
      _nearSampleIdx[m] = 0;
      _nearDistSq[m] = Infinity;
      _nearDist[m] = Infinity;
    }
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = trailGrid.get(`${bx + dx},${bz + dz}`);
        if (!cell) continue;
        for (let j = 0; j < cell.length; j++) {
          const entry = cell[j];
          const tIdx = entry.trailIdx;
          const p = trails[tIdx].centers[entry.sampleIdx];
          const d = (x - p.x) ** 2 + (z - p.z) ** 2;

          let existing = -1;
          for (let m = 0; m < _nearCount; m++) {
            if (_nearTrailIdx[m] === tIdx) { existing = m; break; }
          }
          if (existing >= 0) {
            if (d < _nearDistSq[existing]) {
              _nearDistSq[existing] = d;
              _nearSampleIdx[existing] = entry.sampleIdx;
              let pos = existing;
              while (pos > 0 && _nearDistSq[pos] < _nearDistSq[pos - 1]) {
                const td = _nearDistSq[pos - 1], tt = _nearTrailIdx[pos - 1], ti = _nearSampleIdx[pos - 1];
                _nearDistSq[pos - 1] = _nearDistSq[pos]; _nearTrailIdx[pos - 1] = _nearTrailIdx[pos]; _nearSampleIdx[pos - 1] = _nearSampleIdx[pos];
                _nearDistSq[pos] = td; _nearTrailIdx[pos] = tt; _nearSampleIdx[pos] = ti;
                pos--;
              }
            }
          } else if (_nearCount < MAX_NEAR || d < _nearDistSq[_nearCount - 1]) {
            let insertAt = _nearCount < MAX_NEAR ? _nearCount++ : MAX_NEAR - 1;
            while (insertAt > 0 && d < _nearDistSq[insertAt - 1]) {
              _nearDistSq[insertAt] = _nearDistSq[insertAt - 1];
              _nearTrailIdx[insertAt] = _nearTrailIdx[insertAt - 1];
              _nearSampleIdx[insertAt] = _nearSampleIdx[insertAt - 1];
              insertAt--;
            }
            _nearDistSq[insertAt] = d;
            _nearTrailIdx[insertAt] = tIdx;
            _nearSampleIdx[insertAt] = entry.sampleIdx;
          }
        }
      }
    }
    for (let m = 0; m < _nearCount; m++) {
      _nearDist[m] = Math.sqrt(_nearDistSq[m]);
    }
    return _nearCount;
  }

  function nearestTrail(x: number, z: number) {
    const count = queryNearestTrails(x, z);
    if (count === 0) return { distance: Infinity, trailIdx: 0, index: 0 };
    return { distance: _nearDist[0], trailIdx: _nearTrailIdx[0], index: _nearSampleIdx[0] };
  }

  function riverAndBridgeHeight(x: number, z: number, base: number): number {
    let h = base;
    const riverDist = Math.abs(z - bridgeZ);
    if (riverDist < 26 && Math.abs(x) < 1200) {
      const riverDip = (1 - smooth(8, 26, riverDist)) * (1 - smooth(1050, 1200, Math.abs(x)));
      const bedY = riverDist < 9 ? 8.9 : 10.6;
      h = THREE.MathUtils.lerp(h, bedY, riverDip * .92);
    }
    for (const bx of bridgeXs) {
      if (Math.abs(x - bx) < bridgeHalfW + 1.5 && Math.abs(z - bridgeZ) < bridgeHalfL + 12) {
        const xBlend = 1 - smooth(bridgeHalfW - .4, bridgeHalfW + 1.5, Math.abs(x - bx));
        const zApproach = 1 - smooth(bridgeHalfL - 2, bridgeHalfL + 12, Math.abs(z - bridgeZ));
        const arch = Math.cos(((z - bridgeZ) / bridgeHalfL) * (Math.PI * .5)) * 1.1;
        h = THREE.MathUtils.lerp(h, bridgeDeckY + Math.max(0, arch), xBlend * zApproach);
      }
    }
    return h;
  }

  function computeBermTurn(tr: BuiltTrail, k: number): number {
    return tr.turns[THREE.MathUtils.clamp(k, 0, tr.count)];
  }

  const _evalOut = { y: 0, bypassEdgeDist: Infinity };

  function evalTrailBedAndOffset(tr: BuiltTrail, k: number, dist: number, otherDist: number, otherHalfW: number, x: number, z: number): { y: number; bypassEdgeDist: number } {
    const k0 = Math.max(0, k - 1), k1 = Math.min(tr.count, k + 1);
    const a = tr.centers[k0], b = tr.centers[k1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const denom = Math.max(1e-4, dx * dx + dz * dz);
    const t = THREE.MathUtils.clamp(((x - a.x) * dx + (z - a.z) * dz) / denom, 0, 1);
    const along = (k0 + t * (k1 - k0)) * tr.ds;

    const bed = THREE.MathUtils.lerp(a.y, b.y, t);
    const halfW = tr.width * .5;

    // Suppress outer shoulder bank & corner berm inside trail intersection zones so crossing/merging has zero lip
    const junctionClear = otherDist < Infinity ? smooth(otherHalfW + 1.5, otherHalfW + 15, otherDist) : 1;
    const bank = dist > halfW + 1
      ? Math.sin(Math.min((dist - halfW - 1) / 14, 1) * Math.PI) * .75 * (1 - smooth(halfW + 10, 26, dist)) * junctionClear
      : 0;

    const cx = THREE.MathUtils.lerp(a.x, b.x, t);
    const cz = THREE.MathUtils.lerp(a.z, b.z, t);
    const rightVec = tr.rights[k];
    const signedLat = (x - cx) * rightVec.x + (z - cz) * rightVec.z;

    let wallRaise = 0;
    let wallFade = 1;
    for (let w = 0; w < wallrides.length; w++) {
      const wr = wallrides[w];
      if (wr.trail === tr) {
        const wc = wr.frac * tr.length;
        const dAlongWall = Math.abs(along - wc);
        wallFade = Math.min(wallFade, smooth(wr.span * .35, wr.span * .75, dAlongWall));
        const alongEnv = 1 - smooth(wr.span * .35, wr.span * .5, dAlongWall);
        const latPos = signedLat * wr.side;
        if (alongEnv > 0 && latPos > 1.8 && latPos < 9.6) {
          // Steep ~52° linear riding face (1.8..5.2) matching timber slats exactly, plus smooth back-slope (5.2..9.6)
          const faceProf = latPos <= 5.2
            ? THREE.MathUtils.clamp((latPos - 1.8) / 3.4, 0, 1)
            : 1 - smooth(5.2, 9.6, latPos);
          wallRaise = Math.max(wallRaise, alongEnv * faceProf * wr.height * 1.15);
        }
      }
    }

    let gardenBump = 0;
    for (let g = 0; g < rockGardenCenters.length; g++) {
      const rg = rockGardenCenters[g];
      if (rg.trail === tr) {
        const dAlong = Math.abs(along - rg.frac * tr.length);
        if (dAlong < rg.len * .5 && Math.abs(signedLat) < halfW * .85) {
          const env = (1 - smooth(rg.len * .3, rg.len * .5, dAlong)) * (1 - smooth(halfW * .5, halfW * .85, Math.abs(signedLat)));
          gardenBump += (.16 + .12 * Math.sin(x * 1.9 + z * 1.4) * Math.cos(z * 2.1 - x * 1.1)) * env;
        }
      }
    }

    // Laterally-scoped optional A-Line features + wide C1 Dirt B-Line Bypass & Easy-Trail Side Spurs
    let optFeatH = 0;
    let optGapActive = false;
    let minBypassEdgeDist = Infinity;
    let bypassSuppress = 0;
    let bermBypassFade = 1;
    for (let oi = 0; oi < tr.optFeatures.length; oi++) {
      const opt = tr.optFeatures[oi];
      const dS = Math.abs(along - opt.centerS);
      if (dS <= opt.halfSpan + 10) {
        const bell = bLineBell(along, opt.centerS, opt.coreHalf, opt.halfSpan);
        const sep = smooth(.02, .30, bell);
        const throatPad = (1 - sep) * 2.2;
        if (opt.hasBypass && sep > 0) {
          const bLat = opt.bOffset * bell;
          const bDist = Math.abs(signedLat - bLat) - (4.8 + throatPad);
          bypassSuppress = Math.max(bypassSuppress, sep * (1 - smooth(0, 7.2, bDist)));
          const adjDist = bDist + (1 - sep) * 28;
          if (adjDist < minBypassEdgeDist) minBypassEdgeDist = adjDist;
        }
        const spurLat = opt.hardOnSide ? opt.sideOffset * bell : 0;
        if (opt.hardOnSide && sep > 0) {
          const sDist = Math.abs(signedLat - spurLat) - (4.0 + throatPad);
          bypassSuppress = Math.max(bypassSuppress, sep * (1 - smooth(0, 6.6, sDist)));
          const adjDist = sDist + (1 - sep) * 28;
          if (adjDist < minBypassEdgeDist) minBypassEdgeDist = adjDist;
        }
        const dHardLat = signedLat - spurLat;
        const absHardLat = Math.abs(dHardLat);
        const aMask = 1 - smooth(opt.aHalfW, opt.aHalfW + 3.2, absHardLat);
        if (opt.kind === 'drop') {
          if (aMask > 0) optFeatH += dropProfile(along, opt.centerS, opt.height) * aMask;
        } else if (opt.kind === 'skinny') {
          if (aMask > 0) optFeatH += bridgeBump(along, opt.centerS, 6.0, 9.5, opt.height) * aMask;
        } else if (opt.kind === 'rocksteps') {
          if (aMask > 0) optFeatH += rockStepsProfile(along, opt.centerS, opt.height) * aMask;
        } else if (opt.kind === 'sharkfin') {
          const finEnv = opt.hardOnSide
            ? 1 - smooth(2.2, 4.8, absHardLat)
            : opt.bSide === 1
              ? (1 - smooth(1.6, 5.2, dHardLat)) * smooth(-4.8, -2.0, dHardLat)
              : (1 - smooth(1.6, 5.2, -dHardLat)) * smooth(-4.8, -2.0, -dHardLat);
          if (finEnv > 0) optFeatH += sharkFinProfile(along, opt.centerS, opt.height) * finEnv;
        } else if (opt.kind === 'skybridge') {
          const gullyEnv = (1 - smooth(4, 13, dS)) * (1 - smooth(2.6, 5.8, absHardLat));
          if (gullyEnv > 0) optFeatH -= 1.45 * gullyEnv;
        } else if (opt.kind === 'gap') {
          const lipS = opt.centerS - opt.gapLen * .5;
          if (along > lipS + 1.2 && along < lipS + opt.gapLen - 1.2 && absHardLat < opt.aHalfW + 2.8) {
            optGapActive = true;
          }
          const gapLatMask = 1 - smooth(opt.aHalfW + .8, opt.aHalfW + 4.8, absHardLat);
          if (gapLatMask > 0) optFeatH += canyonGapProfile(along, opt) * gapLatMask;
        } else if (opt.kind === 'stepup') {
          if (aMask > 0) optFeatH += stepUpProfile(along, opt.centerS, opt.height) * aMask;
        } else if (opt.kind === 'stepdown') {
          if (aMask > 0) optFeatH += stepDownProfile(along, opt.centerS, opt.height) * aMask;
        } else if (opt.kind === 'rockgarden') {
          if (aMask > 0) optFeatH += rockGardenProfile(along, dHardLat, opt.centerS, opt.height) * aMask;
        } else if (opt.kind === 'rockslab') {
          if (aMask > 0) optFeatH += rockSlabProfile(along, opt.centerS, opt.height) * aMask;
        } else if (opt.kind === 'chute') {
          const chuteMask = 1 - smooth(4.2, 7.6, absHardLat);
          if (chuteMask > 0) optFeatH += chuteProfile(along, dHardLat, opt.centerS, opt.height, opt.bSide) * chuteMask;
        } else if (opt.kind === 'offcamber') {
          optFeatH += offCamberProfile(along, dHardLat, opt.centerS, opt.height, opt.bSide);
        }
      }
    }

    const bypassFlatFade = 1 - bypassSuppress;
    const baseFeat = tr.featureHeight(along);
    const isAnyGap = tr.isGap(along) || optGapActive;
    const gapMask = (isAnyGap ? 1 : (1 - smooth(halfW + 1, halfW + 8, dist))) * bypassFlatFade;
    const totalFeat = baseFeat * gapMask + optFeatH;

    // High concave sculpted berms on every turn (up to ~4.2m tall), suppressed along any B-Line bypass or side-spur side
    let bermRaise = 0;
    const turn = THREE.MathUtils.lerp(computeBermTurn(tr, k0), computeBermTurn(tr, k1), t);
    const absTurn = Math.abs(turn);
    if (absTurn > .05) {
      const bermSide = -Math.sign(turn);
      for (let oi = 0; oi < tr.optFeatures.length; oi++) {
        const opt = tr.optFeatures[oi];
        if ((opt.hasBypass || opt.hardOnSide) && opt.bSide === bermSide && Math.abs(along - opt.centerS) <= opt.halfSpan + 10) {
          bermBypassFade *= 1 - smooth(.01, .28, bLineBell(along, opt.centerS, opt.coreHalf, opt.halfSpan + 8)) * .98;
        }
      }
      const latOut = bermSide * signedLat;
      const crestLat = halfW + 1.6;
      if (latOut > -.9 && latOut < crestLat + 9.0) {
        const turnMag = Math.pow(smooth(.05, .62, absTurn), .75);
        const endFade = smooth(18, 52, along) * smooth(18, 55, tr.length - along);
        const bridgeFade = smooth(bridgeHalfL + 8, bridgeHalfL + 28, Math.abs(z - bridgeZ));
        const featFade = 1 - smooth(.6, 2.4, Math.abs(totalFeat)) * .65;
        const profile = latOut <= crestLat
          ? Math.pow(THREE.MathUtils.clamp((latOut + .9) / (crestLat + .9), 0, 1), 1.75)
          : 1 - smooth(crestLat, crestLat + 9.0, latOut);
        const peakH = turnMag * 4.2 * endFade * bridgeFade * wallFade * junctionClear * featFade * bermBypassFade;
        bermRaise = profile * peakH;
      }
    }

    _evalOut.y = bed + bank * bypassFlatFade + bermRaise + wallRaise + gardenBump + totalFeat;
    _evalOut.bypassEdgeDist = minBypassEdgeDist;
    return _evalOut;
  }

  // Terraced hillside alcoves for hidden Easter eggs (populated after trail-clear search)
  const eggPads: Array<{ x: number; z: number; y: number; innerR: number; outerR: number }> = [];

  function baseTrailHeight(x: number, z: number): number {
    const raw = rawHeight(x, z);
    let trailY = raw;
    let minEdgeDistForEgg = Infinity;
    const nCount = queryNearestTrails(x, z);
    if (nCount > 0 && _nearDist[0] <= 52) {
      let wSum = 0, weightedY = 0;
      let invSum = 0, invWeightedY = 0;
      let effEdgeDist = Infinity;

      for (let m = 0; m < nCount; m++) {
        const distM = _nearDist[m];
        if (distM > 52) break;
        const trM = trails[_nearTrailIdx[m]];
        const hwM = trM.width * .5;
        let otherDist = Infinity, otherHalfW = 0;
        for (let k = 0; k < nCount; k++) {
          if (k === m || _nearDist[k] > 52) continue;
          if (_nearDist[k] < otherDist) {
            otherDist = _nearDist[k];
            otherHalfW = trails[_nearTrailIdx[k]].width * .5;
          }
        }
        const eM = evalTrailBedAndOffset(trM, _nearSampleIdx[m], distM, otherDist, otherHalfW, x, z);
        const yM = eM.y;
        const dEffM = Math.min(distM - hwM, eM.bypassEdgeDist);
        if (dEffM < effEdgeDist) effEdgeDist = dEffM;
        const wM = 1 - smooth(-1.5, 18, dEffM);
        wSum += wM;
        weightedY += yM * wM;
        const inv = 1 / Math.max(1, dEffM);
        invSum += inv;
        invWeightedY += yM * inv;
      }

      minEdgeDistForEgg = effEdgeDist;
      const targetY = wSum > 1e-4 ? weightedY / wSum : weightedY / Math.max(1e-4, invSum) + 0 * invWeightedY;
      const finalTargetY = wSum > 1e-4 ? targetY : invWeightedY / invSum;
      const shoulderBlend = smooth(2.5, 34, effEdgeDist);
      trailY = THREE.MathUtils.lerp(finalTargetY, raw, shoulderBlend);
    }

    const parkDist = Math.hypot(x - PARK_X, z - PARK_Z);
    if (parkDist < 135) {
      const parkMask = 1 - smooth(94, 135, parkDist);
      const parkH = skillsParkSurfaceHeight(x, z);
      trailY = parkMask >= .999 ? parkH : THREE.MathUtils.lerp(trailY, parkH, parkMask);
    }
    if (Math.abs(x - BASE_X) < 138 && z < -1798 && z > -2078) {
      const maskX = 1 - smooth(108, 138, Math.abs(x - BASE_X));
      const maskN = 1 - smooth(-1809, -1800, z);
      const maskS = smooth(-2078, -2048, z);
      const baseMask = maskX * maskN * maskS;
      if (baseMask > 0) {
        const campH = baseCampSurfaceHeight(x, z);
        trailY = baseMask >= .999 ? campH : THREE.MathUtils.lerp(trailY, campH, baseMask);
      }
    }
    if (eggPads.length > 0 && parkDist > 120) {
      const trailProtect = smooth(2.0, 6.2, minEdgeDistForEgg);
      if (trailProtect > 0) {
        for (let ei = 0; ei < eggPads.length; ei++) {
          const pad = eggPads[ei];
          const dx = x - pad.x, dz = z - pad.z;
          if (Math.abs(dx) > pad.outerR || Math.abs(dz) > pad.outerR) continue;
          const dist = Math.hypot(dx, dz);
          if (dist < pad.outerR) {
            const blend = (1 - smooth(pad.innerR, pad.outerR, dist)) * trailProtect;
            trailY = THREE.MathUtils.lerp(trailY, pad.y, blend);
          }
        }
      }
    }
    return riverAndBridgeHeight(x, z, trailY);
  }

  // Dynamic Teeter-Totters (slope-aligned with smooth entry/exit transitions)
  interface DynamicSeesaw {
    origin: THREE.Vector3;
    tan: THREE.Vector3;
    right: THREE.Vector3;
    yaw: number;
    halfLen: number;
    halfWidth: number;
    basePitch: number;
    maxAngle: number;
    angle: number;
    vel: number;
    fulcrumY: number;
    beam: THREE.Group | null;
  }
  const seesaws: DynamicSeesaw[] = [];
  for (const opt of optionalFeatures) {
    if (opt.kind !== 'seesaw') continue;
    const idx = Math.floor(opt.trail.count * opt.frac);
    const origin = opt.trail.centers[idx].clone();
    const tan = opt.trail.tangents[idx].clone();
    tan.y = 0; tan.normalize();
    const right = new THREE.Vector3(-tan.z, 0, tan.x).normalize();
    if (opt.hardOnSide && opt.sideOffset !== 0) {
      origin.addScaledVector(right, opt.sideOffset);
    }
    const halfLen = 6.2;
    const yBack = baseTrailHeight(origin.x - tan.x * halfLen, origin.z - tan.z * halfLen);
    const yFwd = baseTrailHeight(origin.x + tan.x * halfLen, origin.z + tan.z * halfLen);
    const basePitch = THREE.MathUtils.clamp(Math.atan2(yFwd - yBack, halfLen * 2), -.32, .32);
    seesaws.push({
      origin,
      tan,
      right,
      yaw: Math.atan2(-tan.x, -tan.z),
      halfLen,
      halfWidth: 1.05,
      basePitch,
      maxAngle: .065,
      angle: .045,
      vel: 0,
      fulcrumY: Math.max(baseTrailHeight(origin.x, origin.z), (yBack + yFwd) * .5) + .42,
      beam: null,
    });
  }
  // Skills Park Teeter-Totter (x=377, z=-1576, oriented straight along -Z)
  {
    const parkYBack = baseTrailHeight(377, -1576 + 5.4);
    const parkYFwd = baseTrailHeight(377, -1576 - 5.4);
    const parkPitch = THREE.MathUtils.clamp(Math.atan2(parkYFwd - parkYBack, 10.8), -.25, .25);
    seesaws.push({
      origin: new THREE.Vector3(377, 0, -1576),
      tan: new THREE.Vector3(0, 0, -1),
      right: new THREE.Vector3(1, 0, 0),
      yaw: 0,
      halfLen: 5.4,
      halfWidth: 1.0,
      basePitch: parkPitch,
      maxAngle: .065,
      angle: .045,
      vel: 0,
      fulcrumY: Math.max(baseTrailHeight(377, -1576), (parkYBack + parkYFwd) * .5) + .42,
      beam: null,
    });
  }

  // Solid cantilevered wooden drop decks (single source of truth shared by height(), surfaceAt(), and addWoodenDrop())
  interface DropDeck {
    ox: number; oz: number;
    tx: number; tz: number;
    rx: number; rz: number;
    lipY: number;
    rearZ: number; rearY: number;
    fwdZ: number;
    halfW: number;
    topOff: number;
  }
  const dropDecks: DropDeck[] = [];

  function height(x: number, z: number): number {
    let h = baseTrailHeight(x, z);
    // Solid wooden drop cantilevered decks & linear rear ramps so tires never clip through planks
    for (let di = 0; di < dropDecks.length; di++) {
      const dd = dropDecks[di];
      const dx = x - dd.ox, dz = z - dd.oz;
      if (Math.abs(dx) > 8.5 || Math.abs(dz) > 8.5) continue;
      const localZ = -(dx * dd.tx + dz * dd.tz); // +Z behind lip (approach), -Z forward toward lip
      if (localZ < dd.fwdZ || localZ > dd.rearZ + .55) continue;
      const localX = Math.abs(dx * dd.rx + dz * dd.rz);
      if (localX > dd.halfW + .35) continue;
      const deckTop = localZ <= 0
        ? dd.lipY + dd.topOff
        : dd.lipY + dd.rearY * (localZ / dd.rearZ) + dd.topOff;
      if (deckTop > h) {
        const latBlend = 1 - smooth(dd.halfW - .05, dd.halfW + .35, localX);
        const rearBlend = localZ <= dd.rearZ - .25 ? 1 : 1 - smooth(dd.rearZ - .25, dd.rearZ + .55, localZ);
        const yBlend = h + (deckTop - h) * latBlend * rearBlend;
        if (yBlend > h) h = yBlend;
      }
    }
    // Dynamic Teeter-Totter beam decks with smooth approach/exit blending (zero cliff teleport)
    for (let si = 0; si < seesaws.length; si++) {
      const ss = seesaws[si];
      const dx = x - ss.origin.x, dz = z - ss.origin.z;
      if (Math.abs(dx) > 10 || Math.abs(dz) > 10) continue;
      const along = dx * ss.tan.x + dz * ss.tan.z;
      const lat = Math.abs(dx * ss.right.x + dz * ss.right.z);
      if (Math.abs(along) <= ss.halfLen + 1.6 && lat <= ss.halfWidth + .45) {
        const deckY = ss.fulcrumY + along * Math.sin(ss.basePitch + ss.angle) + .08;
        if (deckY > h) {
          const entryBlend = 1 - smooth(ss.halfLen - .5, ss.halfLen + 1.6, Math.abs(along));
          const latBlend = 1 - smooth(ss.halfWidth - .12, ss.halfWidth + .45, lat);
          h += (deckY - h) * entryBlend * latBlend;
        }
      }
    }
    // Elevated Sky-Bridges & Peeled Log Rides (along A-Lines or side spurs)
    const nCount = queryNearestTrails(x, z);
    for (let m = 0; m < nCount; m++) {
      if (_nearDist[m] >= 52) break;
      const tr = trails[_nearTrailIdx[m]];
      if (tr.optFeatures.length === 0) continue;
      const k = _nearSampleIdx[m];
      const k0 = Math.max(0, k - 1), k1 = Math.min(tr.count, k + 1);
      const a = tr.centers[k0], b = tr.centers[k1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const denom = Math.max(1e-4, dx * dx + dz * dz);
      const t = THREE.MathUtils.clamp(((x - a.x) * dx + (z - a.z) * dz) / denom, 0, 1);
      const along = (k0 + t * (k1 - k0)) * tr.ds;
      const bed = THREE.MathUtils.lerp(a.y, b.y, t);
      const cx = THREE.MathUtils.lerp(a.x, b.x, t);
      const cz = THREE.MathUtils.lerp(a.z, b.z, t);
      const rVec = tr.rights[k];
      const signedLat = (x - cx) * rVec.x + (z - cz) * rVec.z;
      for (let oi = 0; oi < tr.optFeatures.length; oi++) {
        const opt = tr.optFeatures[oi];
        const spurLat = opt.hardOnSide ? opt.sideOffset * bLineBell(along, opt.centerS, opt.coreHalf, opt.halfSpan) : 0;
        const absLat = Math.abs(signedLat - spurLat);
        if (opt.kind === 'skybridge') {
          if (Math.abs(along - opt.centerS) <= 20.5 && absLat <= 2.35) {
            const gullyEnv = (1 - smooth(4, 13, Math.abs(along - opt.centerS))) * (1 - smooth(2.6, 5.8, absLat));
            const baseRef = Math.max(bed, h + 1.45 * gullyEnv);
            const deckY = baseRef + skyBridgeDeckProfile(along, opt.centerS, opt.height) + .08;
            const edgeDrop = smooth(1.45, 2.35, absLat) * 2.8;
            if (deckY - edgeDrop > h) h = deckY - edgeDrop;
          }
        } else if (opt.kind === 'logride') {
          if (Math.abs(along - opt.centerS) <= 11.5 && absLat <= 1.45) {
            const crownY = Math.max(bed, h) + logRideProfile(along, opt.centerS, opt.height) + .06;
            const sideRoll = smooth(.62, 1.45, absLat) * 1.4;
            if (crownY - sideRoll > h) h = crownY - sideRoll;
          }
        } else if (opt.kind === 'aframe') {
          if (Math.abs(along - opt.centerS) <= 11.5 && absLat <= 2.35) {
            const deckY = Math.max(bed, h) + aFrameProfile(along, opt.centerS, opt.height) + .08;
            const edgeDrop = smooth(1.55, 2.35, absLat) * 2.6;
            if (deckY - edgeDrop > h) h = deckY - edgeDrop;
          }
        }
      }
    }
    return h;
  }

  function sample(s: number, lateral = 0): TrackSample {
    const tr = mainBaseTrail;
    const clamped = THREE.MathUtils.clamp(s, 0, tr.length), f = clamped / tr.ds;
    const i = Math.min(tr.count - 1, Math.floor(f)), u = f - i;
    const position = tr.centers[i].clone().lerp(tr.centers[i + 1], u);
    const tangent = tr.tangents[i].clone().lerp(tr.tangents[i + 1], u).normalize();
    const right = tr.rights[i].clone().lerp(tr.rights[i + 1], u).normalize();
    position.addScaledVector(right, lateral);
    position.y = height(position.x, position.z);
    const turn = tr.tangents[Math.min(tr.count, i + 7)].x - tr.tangents[Math.max(0, i - 7)].x;
    return {
      position, tangent, right,
      slope: tangent.y / Math.max(.1, Math.hypot(tangent.x, tangent.z)),
      width: tr.width, surface: 'dirt', section: tr.name,
      curvature: turn / (14 * tr.ds), jump: 0,
    };
  }

  function surfaceAt(x: number, z: number): SurfaceType {
    if (onRiverBridge(x, z)) return 'wood';
    if (Math.hypot(x - westTimberPt.x, z - westTimberPt.z) < 12) return 'wood';
    for (let si = 0; si < seesaws.length; si++) {
      const ss = seesaws[si];
      const dx = x - ss.origin.x, dz = z - ss.origin.z;
      if (Math.abs(dx) <= 9 && Math.abs(dz) <= 9
        && Math.abs(dx * ss.tan.x + dz * ss.tan.z) <= ss.halfLen
        && Math.abs(dx * ss.right.x + dz * ss.right.z) <= ss.halfWidth) {
        return 'wood';
      }
    }

    for (let di = 0; di < dropDecks.length; di++) {
      const dd = dropDecks[di];
      const dx = x - dd.ox, dz = z - dd.oz;
      if (Math.abs(dx) > 7 || Math.abs(dz) > 7) continue;
      const localZ = -(dx * dd.tx + dz * dd.tz);
      if (localZ >= dd.fwdZ && localZ <= dd.rearZ && Math.abs(dx * dd.rx + dz * dd.rz) <= dd.halfW + .08) {
        return 'wood';
      }
    }

    if (Math.hypot(x - PARK_X, z - PARK_Z) < 130) {
      for (const lane of DROP_LANES) {
        if (Math.abs(x - lane.x) < 2.6 && z <= -1447 && z >= DROP_LIP_Z) return 'wood';
      }
      if (Math.abs(x - 377) < 2.0 && z <= -1514 && z >= -1534) return 'wood';
      if (Math.abs(x - 377) < 1.1 && z <= -1542 && z >= -1562) return 'wood';
      if (x >= 390.6 && x <= 396.5 && z <= -1522 && z >= -1578) return 'wood';
      if (Math.abs(x - 326) < 5.2 && z <= -1556 && z >= -1580) return 'rock';
      const oz = THREE.MathUtils.clamp(z - PUMP_Z, -PUMP_HALF_S, PUMP_HALF_S);
      if (Math.abs(Math.hypot(x - PUMP_X, (z - PUMP_Z) - oz) - PUMP_R) < 4.3) return 'asphalt';
      if (x >= 346 && x <= 370 && z < DROP_LIP_Z && z >= -1496) return 'dirt';
      if (Math.abs(x - 256) < 4.2 && z <= -1534 && z >= -1612) return 'dirt';
    }

    if (Math.abs(x - BASE_X) < 118 && z < -1800 && z > -2056) {
      if (Math.abs(x - 26) < 2.3 && z <= -1959 && z >= -1969) return 'wood';
      for (let li = 0; li < basePumpLoops.length; li++) {
        const loop = basePumpLoops[li];
        const hit = nearestPumpPoint(loop, x, z);
        if (hit.distSq < (loop.width * .5 + .45) ** 2) return 'asphalt';
      }
      if (x > -46 && x < 46 && z < -1802 && z > -2006) return 'dirt';
    }

    const n = nearestTrail(x, z);
    const trHit = trails[n.trailIdx];
    const alongHit = n.index * trHit.ds;
    const rVecHit = trHit.rights[n.index];
    const signedLatHit = (x - trHit.centers[n.index].x) * rVecHit.x + (z - trHit.centers[n.index].z) * rVecHit.z;
    let onBypass = false;
    for (let oi = 0; oi < trHit.optFeatures.length; oi++) {
      const opt = trHit.optFeatures[oi];
      if (Math.abs(alongHit - opt.centerS) > opt.halfSpan) continue;
      if (opt.hasBypass) {
        const bLat = opt.bOffset * bLineBell(alongHit, opt.centerS, opt.coreHalf, opt.halfSpan);
        if (Math.abs(signedLatHit - bLat) <= 3.8) {
          onBypass = true;
          break;
        }
      }
      if (opt.hardOnSide) {
        const spurLat = opt.sideOffset * bLineBell(alongHit, opt.centerS, opt.coreHalf, opt.halfSpan);
        const absLat = Math.abs(signedLatHit - spurLat);
        if (absLat <= 3.8) {
          if (opt.kind === 'drop' && Math.abs(alongHit - opt.centerS) < 4.5 && absLat < 2.6) return 'wood';
          if (opt.kind === 'skinny' && Math.abs(alongHit - opt.centerS) < 8.5 && absLat < 1.35) return 'wood';
          if (opt.kind === 'logride' && Math.abs(alongHit - opt.centerS) <= 11.5 && absLat <= 1.05) return 'wood';
          if (opt.kind === 'skybridge' && Math.abs(alongHit - opt.centerS) <= 20.5 && absLat <= 1.75) return 'wood';
          if (opt.kind === 'sharkfin' && alongHit <= opt.centerS + .4 && alongHit >= opt.centerS - 10.8 && absLat < 2.2) return 'wood';
          if (opt.kind === 'rocksteps' && Math.abs(alongHit - opt.centerS) <= 11.5 && absLat <= 2.8) return 'rock';
          if (opt.kind === 'rockgarden' && Math.abs(alongHit - opt.centerS) <= 12.2 && absLat <= 3.2) return 'rock';
          if (opt.kind === 'rockslab' && Math.abs(alongHit - opt.centerS) <= 14.0 && absLat <= 3.4) return 'rock';
          if (opt.kind === 'aframe' && Math.abs(alongHit - opt.centerS) <= 11.5 && absLat <= 1.85) return 'wood';
          if (opt.kind === 'stepup' && alongHit <= opt.centerS - 5.8 && alongHit >= opt.centerS - 13.5 && absLat < 2.6) return 'wood';
          if (opt.kind === 'stepdown' && alongHit <= opt.centerS - 3.3 && alongHit >= opt.centerS - 11.5 && absLat < 2.7) return 'wood';
          if (opt.kind === 'gap') {
            const lipS = opt.centerS - opt.gapLen * .5;
            if (alongHit <= lipS && alongHit >= lipS - 7.5 && absLat < 2.9) return 'wood';
          }
          return 'dirt';
        }
      }
    }
    if (onBypass) return 'dirt';
    if (n.distance < Math.max(trHit.width * .78, trHit.width * .5 + 2.2)) {
      const tr = trHit;
      const along = alongHit;
      const signedLat = signedLatHit;
      for (const wr of wallrides) {
        if (wr.trail === tr && Math.abs(along - wr.frac * tr.length) < wr.span * .46 && signedLat * wr.side > 1.7) {
          return 'wood';
        }
      }
      for (let oi = 0; oi < tr.optFeatures.length; oi++) {
        const opt = tr.optFeatures[oi];
        if (opt.hardOnSide || Math.abs(along - opt.centerS) > opt.halfSpan) continue;
        const absLat = Math.abs(signedLat);
        if (opt.kind === 'drop' && Math.abs(along - opt.centerS) < 4.5 && absLat < 2.6) return 'wood';
        if (opt.kind === 'skinny' && Math.abs(along - opt.centerS) < 8.5 && absLat < 1.35) return 'wood';
        if (opt.kind === 'logride' && Math.abs(along - opt.centerS) <= 11.5 && absLat <= 1.05) return 'wood';
        if (opt.kind === 'skybridge' && Math.abs(along - opt.centerS) <= 20.5 && absLat <= 1.75) return 'wood';
        if (opt.kind === 'sharkfin' && along <= opt.centerS + .4 && along >= opt.centerS - 10.8 && Math.abs(signedLat - (-opt.bSide * 1.85)) < 2.2) return 'wood';
        if (opt.kind === 'rocksteps' && Math.abs(along - opt.centerS) <= 11.5 && absLat <= 2.8) return 'rock';
        if (opt.kind === 'rockgarden' && Math.abs(along - opt.centerS) <= 12.2 && absLat <= 3.2) return 'rock';
        if (opt.kind === 'rockslab' && Math.abs(along - opt.centerS) <= 14.0 && absLat <= 3.4) return 'rock';
        if (opt.kind === 'aframe' && Math.abs(along - opt.centerS) <= 11.5 && absLat <= 1.85) return 'wood';
        if (opt.kind === 'stepup' && along <= opt.centerS - 5.8 && along >= opt.centerS - 13.5 && absLat < 2.6) return 'wood';
        if (opt.kind === 'stepdown' && along <= opt.centerS - 3.3 && along >= opt.centerS - 11.5 && absLat < 2.7) return 'wood';
        if (opt.kind === 'gap') {
          const lipS = opt.centerS - opt.gapLen * .5;
          if (along <= lipS && along >= lipS - 7.5 && absLat < 2.9) return 'wood';
        }
      }
      if (tr === mainBaseTrail && Math.abs(along - tr.length * .158) < 8.5) return 'wood';
      if (tr === westTrail && Math.abs(along - tr.length * .415) < 8.5) return 'wood';
      if (tr === eastTrail && Math.abs(along - tr.length * .13) < 8.5) return 'wood';
      if (tr === crossTrail && Math.abs(along - tr.length * .86) < 9.0 && Math.abs(signedLat) < 2.0) return 'wood';
      if (tr === riverTrail && Math.abs(along - tr.length * .538) < 8.0 && Math.abs(signedLat) < 1.2) return 'wood';
      if (tr === sunriseTrail && Math.abs(along - tr.length * .16) < 8.5) return 'wood';
      if (tr === upperCrossTrail && Math.abs(along - tr.length * .24) < 9.0 && Math.abs(signedLat) < 2.0) return 'wood';
      if (tr === glacierWestTrail && Math.abs(along - tr.length * .50) < 8.5) return 'wood';
      if (tr === eastBluffTrail && Math.abs(along - tr.length * .15) < 8.5) return 'wood';
      if (tr === eastBluffTrail && Math.abs(along - tr.length * .73) < 8.5) return 'wood';
      if (tr === highlandCrossTrail && Math.abs(along - tr.length * .28) < 9.0 && Math.abs(signedLat) < 2.0) return 'wood';
      if (tr === eastCrossTrail && Math.abs(along - tr.length * .70) < 9.0 && Math.abs(signedLat) < 2.0) return 'wood';
      if (tr === woodsFlowTrail && Math.abs(along - tr.length * .42) < 8.5) return 'wood';
      if (tr === neBluffTrail && Math.abs(along - tr.length * .81) < 8.5) return 'wood';
      if (tr === neBluffTrail && Math.abs(along - tr.length * .15) < 8.5) return 'wood';
      if (tr === eastChuteTrail && Math.abs(along - tr.length * .31) < 8.5) return 'wood';
      if (tr === innerWestTrail && Math.abs(along - tr.length * .56) < 8.5) return 'wood';
      if (tr === upperWestCrossTrail && Math.abs(along - tr.length * .62) < 9.0 && Math.abs(signedLat) < 2.0) return 'wood';
      if (tr === upperEastCrossTrail && Math.abs(along - tr.length * .32) < 9.0 && Math.abs(signedLat) < 2.0) return 'wood';
      if (tr === lowerWestCrossTrail && Math.abs(along - tr.length * .35) < 8.0 && Math.abs(signedLat) < 1.3) return 'wood';
      if (tr === lowerEastCrossTrail && Math.abs(along - tr.length * .75) < 9.0 && Math.abs(signedLat) < 2.0) return 'wood';
      for (const rg of rockGardenCenters) {
        if (rg.trail === tr && Math.abs(along - rg.frac * tr.length) < rg.len * .5) return 'rock';
      }
      if (tr === mainBaseTrail && Math.abs(along - tr.length * .135) < 14) return 'rock';
      if (tr === westTrail && Math.abs(along - tr.length * .21) < 12) return 'rock';
      if (tr === eastTrail && Math.abs(along - tr.length * .195) < 12) return 'rock';
      if (tr === alpineTrail && Math.abs(along - tr.length * .64) < 11) return 'rock';
      if (tr === sunriseTrail && Math.abs(along - tr.length * .55) < 12) return 'rock';
      if (tr === glacierWestTrail && Math.abs(along - tr.length * .12) < 12) return 'rock';
      if (tr === glacierEastTrail && Math.abs(along - tr.length * .11) < 12) return 'rock';
      if (tr === eastBluffTrail && Math.abs(along - tr.length * .27) < 11) return 'rock';
      if (tr === northRidgeTrail && Math.abs(along - tr.length * .24) < 12) return 'rock';
      if (tr === nwGlacierTrail && Math.abs(along - tr.length * .14) < 12) return 'rock';
      if (tr === eastChuteTrail && Math.abs(along - tr.length * .18) < 12) return 'rock';
      if (tr === innerEastTrail && Math.abs(along - tr.length * .55) < 11) return 'rock';
      if (n.trailIdx === 0 && n.index / trails[0].count < .04) return 'rock';
      return 'dirt';
    }
    const h = height(x, z);
    const hx = height(x + 1.5, z) - height(x - 1.5, z);
    const hz = height(x, z + 1.5) - height(x, z - 1.5);
    const grad = Math.hypot(hx, hz) / 3.0;
    if (h > 475 || grad > .55) return 'rock';
    if (grad > .34) return 'scree';
    return 'grass';
  }

  const DIFF_TAG: Record<TrailDifficulty, string> = {
    green: '· GREEN FLOW',
    blue: '· BLUE',
    black: '· ◆ BLACK',
    pro: '· ◆◆ PRO',
  };

  function regionAt(x: number, z: number): string {
    if (Math.abs(x - BASE_X) < 122 && z < -1798 && z > -2062) return 'KOMOREBI BASE CAMP';
    if (Math.hypot(x - PARK_X, z - PARK_Z) < 125) return 'KOMOREBI SKILLS PARK';
    if (Math.abs(z - bridgeZ) < 55 && Math.abs(x) < 1140) return 'RIVER VALLEY';
    const n = nearestTrail(x, z);
    if (n.distance < 22) {
      const tr = trails[n.trailIdx];
      return `${tr.name} ${DIFF_TAG[tr.difficulty]}`;
    }
    if (Math.hypot(x - 260, z + 780) < 165) return 'EASTERN BOWL';
    if (Math.hypot(x + 250, z + 650) < 150) return 'WEST PINE RIDGE';
    if (z > 40) return 'KOMOREBI NORTH PEAK';
    if (z > -120) return 'NEEDLE SUMMIT';
    if (x < -550) return 'FAR-WEST CANYON';
    if (x < -250) return 'WEST BACKCOUNTRY';
    if (x > 550) return 'FAR-EAST BLUFFS';
    if (x > 250) return 'EAST ALPINE FLANK';
    if (z < -1500) return 'LOWER MEADOWS';
    return 'KOMOREBI BACKCOUNTRY';
  }

  // Terrain clipmaps + trackMask covering ALL trails, B-Line bypasses, and hard side spurs
  const terrainMaterial = materialFactory(0xffffff, 'terrain');
  const maskSize = 2048, maskData = new Uint8Array(maskSize * maskSize);
  const texel = DOMAIN / maskSize;
  const stampMaskCircle = (wx: number, wz: number, radiusM: number, val = 255) => {
    const cx = (wx - MIN_X) / texel, cz = (wz - MIN_Z) / texel;
    const r = radiusM / texel;
    for (let iz = Math.floor(cz - r); iz <= Math.ceil(cz + r); iz++) {
      for (let ix = Math.floor(cx - r); ix <= Math.ceil(cx + r); ix++) {
        if (ix >= 0 && iz >= 0 && ix < maskSize && iz < maskSize && (ix - cx) ** 2 + (iz - cz) ** 2 < r * r) {
          maskData[iz * maskSize + ix] = val;
        }
      }
    }
  };
  for (const tr of trails) {
    for (let i = 0; i <= tr.count; i++) {
      const s = i * tr.ds;
      if (tr.isGap(s)) continue;
      if (onRiverBridge(tr.centers[i].x, tr.centers[i].z)) continue;
      let skipCenterMask = false;
      for (let oi = 0; oi < tr.optFeatures.length; oi++) {
        const opt = tr.optFeatures[oi];
        if (opt.hardOnSide) continue;
        if (opt.kind === 'gap') {
          const lipS = opt.centerS - opt.gapLen * .5;
          if (s >= lipS - 3.0 && s <= lipS + opt.gapLen + 3.0) { skipCenterMask = true; break; }
        }
      }
      if (skipCenterMask) continue;
      stampMaskCircle(tr.centers[i].x, tr.centers[i].z, tr.width * .44);
    }
    for (const opt of tr.optFeatures) {
      const steps = Math.ceil((opt.halfSpan * 2) / 1.8);
      for (let si = 0; si <= steps; si++) {
        const s = opt.centerS - opt.halfSpan + (si / steps) * (opt.halfSpan * 2);
        const f = THREE.MathUtils.clamp(s / tr.ds, 0, tr.count - 1);
        const i0 = Math.floor(f), u = f - i0;
        const cx = THREE.MathUtils.lerp(tr.centers[i0].x, tr.centers[i0 + 1].x, u);
        const cz = THREE.MathUtils.lerp(tr.centers[i0].z, tr.centers[i0 + 1].z, u);
        const rx = THREE.MathUtils.lerp(tr.rights[i0].x, tr.rights[i0 + 1].x, u);
        const rz = THREE.MathUtils.lerp(tr.rights[i0].z, tr.rights[i0 + 1].z, u);
        const bell = bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan);
        if (opt.hasBypass) {
          const lat = opt.bOffset * bell;
          stampMaskCircle(cx + rx * lat, cz + rz * lat, 2.7);
        }
        if (opt.hardOnSide) {
          let skipSpurMask = false;
          if (opt.kind === 'gap') {
            const lipS = opt.centerS - opt.gapLen * .5;
            if (s >= lipS - 3.0 && s <= lipS + opt.gapLen + 3.0) skipSpurMask = true;
          }
          if (!skipSpurMask) {
            const lat = opt.sideOffset * bell;
            stampMaskCircle(cx + rx * lat, cz + rz * lat, 2.5);
          }
        }
      }
    }
  }
  // Explicitly clear maskData inside every ravine/gap pit so overlapping trails never punch sky holes into pits
  for (const tr of trails) {
    for (let i = 0; i <= tr.count; i++) {
      const s = i * tr.ds;
      if (tr.isGap(s)) {
        stampMaskCircle(tr.centers[i].x, tr.centers[i].z, tr.width * .62, 0);
      }
    }
    for (const opt of tr.optFeatures) {
      if (opt.kind !== 'gap') continue;
      const lipS = opt.centerS - opt.gapLen * .5;
      const sStart = lipS + 1.5;
      const sEnd = lipS + opt.gapLen - 1.5;
      if (sEnd <= sStart) continue;
      const steps = Math.max(4, Math.ceil((sEnd - sStart) / 1.5));
      for (let si = 0; si <= steps; si++) {
        const s = sStart + (si / steps) * (sEnd - sStart);
        const f = THREE.MathUtils.clamp(s / tr.ds, 0, tr.count - 1);
        const i0 = Math.floor(f), u = f - i0;
        const cx = THREE.MathUtils.lerp(tr.centers[i0].x, tr.centers[i0 + 1].x, u);
        const cz = THREE.MathUtils.lerp(tr.centers[i0].z, tr.centers[i0 + 1].z, u);
        const rx = THREE.MathUtils.lerp(tr.rights[i0].x, tr.rights[i0 + 1].x, u);
        const rz = THREE.MathUtils.lerp(tr.rights[i0].z, tr.rights[i0 + 1].z, u);
        const lat = opt.hardOnSide ? opt.sideOffset * bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 0;
        stampMaskCircle(cx + rx * lat, cz + rz * lat, opt.aHalfW + 2.4, 0);
      }
    }
  }
  const trackMask = new THREE.DataTexture(maskData, maskSize, maskSize, THREE.RedFormat);
  trackMask.magFilter = THREE.LinearFilter;
  trackMask.minFilter = THREE.LinearFilter;
  trackMask.needsUpdate = true;
  if (terrainMaterial instanceof THREE.ShaderMaterial) {
    terrainMaterial.uniforms.uTrackMask.value = trackMask;
    terrainMaterial.uniforms.uMasked.value = 1;
    terrainMaterial.uniforms.uTrackRegion.value.set(MIN_X, MIN_Z, DOMAIN, DOMAIN);
  }

  const terrainColors = [
    new THREE.Color('#82a777'),
    new THREE.Color('#a8b87b'),
    new THREE.Color('#919e92'),
    new THREE.Color('#b8c398'),
    new THREE.Color('#f2e5c0'),
  ];
  type Ring = {
    mesh: THREE.Mesh; positions: Float32Array; colors: Float32Array; local: Float32Array;
    level: number; spacing: number; cx: number; cz: number; target: THREE.BufferGeometry; heights: Float32Array;
  };
  const rings: Ring[] = [];
  for (let level = 0; level < 8; level++) {
    const spacing = 1 * 2 ** level, res = 64, positions: number[] = [], locals: number[] = [], colors: number[] = [];
    const half = res / 2;
    function triangle(x0: number, z0: number, x1: number, z1: number, x2: number, z2: number, y0 = 0, y1 = 0, y2 = 0) {
      for (const [x, z, y] of [[x0, z0, y0], [x1, z1, y1], [x2, z2, y2]]) {
        positions.push(x * spacing, y, z * spacing);
        locals.push(x * spacing, z * spacing, y);
        colors.push(1, 1, 1);
      }
    }
    for (let z = -half; z < half; z++) {
      for (let x = -half; x < half; x++) {
        if (level > 0 && x >= -half / 2 && x < half / 2 && z >= -half / 2 && z < half / 2) continue;
        triangle(x, z, x, z + 1, x + 1, z);
        triangle(x + 1, z, x, z + 1, x + 1, z + 1);
      }
    }
    for (let k = -half; k < half; k++) {
      const depth = -Math.max(6, Math.min(36, spacing * 3));
      triangle(k, -half, k + 1, -half, k, -half, 0, 0, depth); triangle(k + 1, -half, k + 1, -half, k, -half, 0, depth, depth);
      triangle(k, half, k, half, k + 1, half, 0, depth, 0); triangle(k + 1, half, k, half, k + 1, half, 0, depth, depth);
      triangle(-half, k, -half, k, -half, k + 1, 0, depth, 0); triangle(-half, k + 1, -half, k, -half, k + 1, 0, depth, depth);
      triangle(half, k, half, k + 1, half, k, 0, 0, depth); triangle(half, k + 1, half, k + 1, half, k, 0, depth, depth);
    }
    const geometry = new THREE.BufferGeometry();
    const pa = new Float32Array(positions), ca = new Float32Array(colors);
    geometry.setAttribute('position', new THREE.BufferAttribute(pa, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(ca, 3).setUsage(THREE.DynamicDrawUsage));
    const mesh = new THREE.Mesh(geometry, terrainMaterial);
    mesh.frustumCulled = false;
    mesh.name = `Terrain clipmap ${level}`;
    group.add(mesh);
    rings.push({
      mesh, positions: pa, colors: ca, local: new Float32Array(locals),
      level, spacing, cx: Infinity, cz: Infinity, target: geometry, heights: new Float32Array(65 * 65),
    });
  }

  function updateRing(ring: Ring, x: number, z: number) {
    const snap = 16, cx = Math.round(x / snap) * snap, cz = Math.round(z / snap) * snap;
    if (cx === ring.cx && cz === ring.cz) return;
    ring.cx = cx; ring.cz = cz;
    const p = ring.positions, c = ring.colors;
    for (let gz = 0; gz < 65; gz++) {
      for (let gx = 0; gx < 65; gx++) {
        ring.heights[gz * 65 + gx] = baseTrailHeight(cx + (gx - 32) * ring.spacing, cz + (gz - 32) * ring.spacing);
      }
    }
    // Stitch odd outer-boundary vertices to the linear midpoint of even neighbors to eliminate T-junction cracks with level + 1
    if (ring.level < 7) {
      for (let i = 1; i < 64; i += 2) {
        ring.heights[i] = 0.5 * (ring.heights[i - 1] + ring.heights[i + 1]);
        ring.heights[64 * 65 + i] = 0.5 * (ring.heights[64 * 65 + i - 1] + ring.heights[64 * 65 + i + 1]);
        ring.heights[i * 65] = 0.5 * (ring.heights[(i - 1) * 65] + ring.heights[(i + 1) * 65]);
        ring.heights[i * 65 + 64] = 0.5 * (ring.heights[(i - 1) * 65 + 64] + ring.heights[(i + 1) * 65 + 64]);
      }
    }
    for (let k = 0; k < p.length; k += 9) {
      let avg = 0;
      for (let j = 0; j < 3; j++) {
        const n = k / 3 + j, xx = cx + ring.local[n * 3], zz = cz + ring.local[n * 3 + 1];
        const yy = ring.heights[Math.round(ring.local[n * 3 + 1] / ring.spacing + 32) * 65 + Math.round(ring.local[n * 3] / ring.spacing + 32)] + ring.local[n * 3 + 2];
        p[k + j * 3] = xx; p[k + j * 3 + 1] = yy - .16; p[k + j * 3 + 2] = zz; avg += yy / 3;
      }
      const ax = p[k + 3] - p[k], ay = p[k + 4] - p[k + 1], az = p[k + 5] - p[k + 2];
      const bx = p[k + 6] - p[k], by = p[k + 7] - p[k + 1], bz = p[k + 8] - p[k + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const slope = 1 - Math.abs(ny) / Math.max(.1, Math.hypot(nx, ny, nz));
      let zone = avg > 515 ? 4 : avg > 375 ? 3 : avg > 250 ? 1 : 0;
      if (slope > .30) zone = 2;
      const color = terrainColors[zone], variation = .985 + hash(Math.floor(p[k] / 25), Math.floor(p[k + 2] / 25)) * .03;
      for (let j = 0; j < 3; j++) {
        c[k + j * 3] = color.r * variation;
        c[k + j * 3 + 1] = color.g * variation;
        c[k + j * 3 + 2] = color.b * variation;
      }
    }
    ring.target.attributes.position.needsUpdate = true;
    ring.target.attributes.color.needsUpdate = true;
    ring.target.computeVertexNormals();
    // Tilt skirt triangle normals upward so clipmap border skirts blend into terrain shading without harsh dark bands
    const normAttr = ring.target.getAttribute('normal') as THREE.BufferAttribute | undefined;
    if (normAttr) {
      const na = normAttr.array as Float32Array;
      for (let k = 0; k < p.length; k += 9) {
        const v0 = k / 3;
        if (ring.local[v0 * 3 + 2] < 0 || ring.local[(v0 + 1) * 3 + 2] < 0 || ring.local[(v0 + 2) * 3 + 2] < 0) {
          for (let j = 0; j < 3; j++) {
            const o = (v0 + j) * 3;
            const len = Math.hypot(na[o], 0.78, na[o + 2]) || 1;
            na[o] /= len;
            na[o + 1] = 0.78 / len;
            na[o + 2] /= len;
          }
        }
      }
      normAttr.needsUpdate = true;
    }
  }
  rings.forEach(r => { updateRing(r, 0, 0); r.mesh.geometry = r.target.clone(); });
  let clipX = 0, clipZ = 0, pendingX = 0, pendingZ = 0, pendingRing = -1;

  // Build carved dirt & black asphalt ribbons
  const dirt = materialFactory(0xc69d65, 'dirt');
  const edge = materialFactory(0x8e9565, 'rock');
  const worn = materialFactory(0xd8b780, 'dirt');
  edge.side = THREE.DoubleSide; edge.polygonOffset = true; edge.polygonOffsetFactor = -1; edge.polygonOffsetUnits = -2;
  dirt.side = THREE.DoubleSide; dirt.polygonOffset = true; dirt.polygonOffsetFactor = -2; dirt.polygonOffsetUnits = -4;
  worn.side = THREE.DoubleSide; worn.polygonOffset = true; worn.polygonOffsetFactor = -3; worn.polygonOffsetUnits = -6;
  const asphaltMat = materialFactory(0x222529, 'asphalt');
  const asphaltCenter = materialFactory(0x2d3237, 'asphalt');
  const dummy = new THREE.Object3D();
  const markerGeo = new THREE.BoxGeometry(.16, .12, 1.6), markerMat = materialFactory(0xf7d592, 'dirt');

  function isGapAt(tr: BuiltTrail, s: number, lat: number): boolean {
    if (tr.isGap(s)) return true;
    for (let oi = 0; oi < tr.optFeatures.length; oi++) {
      const opt = tr.optFeatures[oi];
      const targetLat = opt.hardOnSide ? opt.sideOffset * bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 0;
      if (opt.kind === 'gap') {
        const lipS = opt.centerS - opt.gapLen * .5;
        if (s > lipS && s < lipS + opt.gapLen && Math.abs(lat - targetLat) < opt.aHalfW + 3.0) return true;
      }
    }
    return false;
  }

  function buildTrailRibbon(
    tr: BuiltTrail,
    trailIdx: number,
    offset: number,
    width: number,
    mat: THREE.Material,
    yOffset: number,
    bermWiden = 0,
    bermShift = 0
  ) {
    const vertices: number[] = [], indices: number[] = [], across = Math.max(2, Math.ceil((width + bermWiden) / 1.0)), stride = across + 1;
    const rowLatStart: number[] = [], rowLatEnd: number[] = [];
    for (let i = 0; i <= tr.count; i++) {
      const c = tr.centers[i], r = tr.rights[i];
      const along = i * tr.ds;
      const turn = computeBermTurn(tr, i);
      const endFade = smooth(18, 52, along) * smooth(18, 55, tr.length - along);
      const bridgeFade = smooth(bridgeHalfL + 8, bridgeHalfL + 28, Math.abs(c.z - bridgeZ));
      const nCount = queryNearestTrails(c.x, c.z);
      let jClear = 1;
      for (let m = 0; m < nCount; m++) {
        if (_nearTrailIdx[m] === trailIdx) continue;
        const ohw = trails[_nearTrailIdx[m]].width * .5;
        jClear = Math.min(jClear, smooth(ohw + 1.5, ohw + 15, _nearDist[m]));
      }
      const turnMag = Math.pow(smooth(.05, .62, Math.abs(turn)), .75) * endFade * bridgeFade * jClear;
      const leftExt = turn > 0 ? turnMag * bermWiden : 0;
      const rightExt = turn < 0 ? turnMag * bermWiden : 0;
      const shift = -Math.sign(turn) * turnMag * bermShift;
      const latStart = offset + shift - width * .5 - leftExt;
      const latEnd = offset + shift + width * .5 + rightExt;
      rowLatStart.push(latStart);
      rowLatEnd.push(latEnd);
      for (let j = 0; j <= across; j++) {
        const lat = THREE.MathUtils.lerp(latStart, latEnd, j / across);
        const wx = c.x + r.x * lat, wz = c.z + r.z * lat;
        vertices.push(wx, baseTrailHeight(wx, wz) + yOffset, wz);
      }
    }
    for (let i = 0; i < tr.count; i++) {
      const midS = (i + .5) * tr.ds;
      const midX = (tr.centers[i].x + tr.centers[i + 1].x) * .5;
      const midZ = (tr.centers[i].z + tr.centers[i + 1].z) * .5;
      if (onRiverBridge(midX, midZ)) continue;
      const l0 = (rowLatStart[i] + rowLatStart[i + 1]) * .5;
      const l1 = (rowLatEnd[i] + rowLatEnd[i + 1]) * .5;
      for (let j = 0; j < across; j++) {
        const midLat = THREE.MathUtils.lerp(l0, l1, (j + .5) / across);
        if (isGapAt(tr, midS, midLat)) continue;
        const a = i * stride + j, b = a + stride;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = mat === worn ? 3 : mat === dirt ? 2 : 1;
    mesh.name = `${tr.name} ribbon`;
    group.add(mesh);
  }

  function buildSideRibbon(
    opt: OptionalFeature,
    trailIdx: number,
    latOffset: number,
    width: number,
    mat: THREE.Material,
    yOffset: number,
    skipGaps = false
  ) {
    const tr = opt.trail;
    const steps = Math.max(28, Math.ceil((opt.halfSpan * 2) / 1.4));
    const across = Math.max(2, Math.ceil(width / 1.1));
    const stride = across + 1;
    const vertices: number[] = [], indices: number[] = [];
    const rowS: number[] = [], rowLat: number[] = [];
    for (let i = 0; i <= steps; i++) {
      const s = opt.centerS - opt.halfSpan + (i / steps) * (opt.halfSpan * 2);
      const f = THREE.MathUtils.clamp(s / tr.ds, 0, tr.count - 1);
      const i0 = Math.floor(f), u = f - i0;
      const cx = THREE.MathUtils.lerp(tr.centers[i0].x, tr.centers[i0 + 1].x, u);
      const cz = THREE.MathUtils.lerp(tr.centers[i0].z, tr.centers[i0 + 1].z, u);
      const rx = THREE.MathUtils.lerp(tr.rights[i0].x, tr.rights[i0 + 1].x, u);
      const rz = THREE.MathUtils.lerp(tr.rights[i0].z, tr.rights[i0 + 1].z, u);
      const bLat = latOffset * bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan);
      rowS.push(s);
      rowLat.push(bLat);
      for (let j = 0; j <= across; j++) {
        const lat = bLat + THREE.MathUtils.lerp(-width * .5, width * .5, j / across);
        const wx = cx + rx * lat, wz = cz + rz * lat;
        vertices.push(wx, baseTrailHeight(wx, wz) + yOffset + trailIdx * .0002, wz);
      }
    }
    for (let i = 0; i < steps; i++) {
      const midS = (rowS[i] + rowS[i + 1]) * .5;
      const bLatMid = (rowLat[i] + rowLat[i + 1]) * .5;
      for (let j = 0; j < across; j++) {
        if (skipGaps) {
          const midLat = bLatMid + THREE.MathUtils.lerp(-width * .5, width * .5, (j + .5) / across);
          if (isGapAt(tr, midS, midLat)) continue;
        }
        const a = i * stride + j, b = a + stride;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = mat === worn ? 3 : mat === dirt ? 2 : 1;
    mesh.name = `${tr.name} ${opt.kind} ${opt.hardOnSide ? 'spur' : 'bypass'}`;
    group.add(mesh);
  }

  const allMarkers: Array<{ pos: THREE.Vector3; yaw: number }> = [];
  trails.forEach((tr, trailIdx) => {
    const w = tr.width;
    const zLayer = trailIdx * .0006;
    buildTrailRibbon(tr, trailIdx, 0, w + 4.2, edge, .018 + zLayer, 3.2, 0);
    buildTrailRibbon(tr, trailIdx, 0, w, dirt, .042 + zLayer, 2.5, 0);
    buildTrailRibbon(tr, trailIdx, 0, Math.min(2.2, w * .34), worn, .062 + zLayer, 0, w * .22);
    for (const opt of tr.optFeatures) {
      if (opt.hasBypass) {
        buildSideRibbon(opt, trailIdx, opt.bOffset, 10.6, edge, .019 + zLayer, false);
        buildSideRibbon(opt, trailIdx, opt.bOffset, 7.8, dirt, .044 + zLayer, false);
        buildSideRibbon(opt, trailIdx, opt.bOffset, 2.8, worn, .063 + zLayer, false);
      } else if (opt.hardOnSide) {
        buildSideRibbon(opt, trailIdx, opt.sideOffset, 9.2, edge, .019 + zLayer, true);
        buildSideRibbon(opt, trailIdx, opt.sideOffset, 6.4, dirt, .044 + zLayer, true);
        buildSideRibbon(opt, trailIdx, opt.sideOffset, 2.3, worn, .063 + zLayer, true);
      }
    }
    for (let i = 0; i < tr.count; i += 8) {
      const along = i * tr.ds;
      if (tr.isGap(along)) continue;
      const turn = computeBermTurn(tr, i);
      for (const side of [-1, 1]) {
        if (isGapAt(tr, along, side * w * .52)) continue;
        let inBypassFork = false;
        for (let oi = 0; oi < tr.optFeatures.length; oi++) {
          const opt = tr.optFeatures[oi];
          if ((opt.hasBypass || opt.hardOnSide) && opt.bSide === side && Math.abs(along - opt.centerS) <= opt.halfSpan + 3) {
            inBypassFork = true;
            break;
          }
        }
        if (inBypassFork) continue;
        // Keep tall berm walls free of edge bumper bars
        if (-Math.sign(turn) * side > 0 && Math.abs(turn) > .16) continue;
        const wx = tr.centers[i].x + tr.rights[i].x * side * (w * .52);
        const wz = tr.centers[i].z + tr.rights[i].z * side * (w * .52);
        if (Math.abs(wz - bridgeZ) < bridgeHalfL + 3) continue;
        if (Math.hypot(wx - PARK_X, wz - PARK_Z) < 105) continue;
        if (Math.abs(wx - BASE_X) < 126 && wz < -1796 && wz > -2066) continue;
        const nCount = queryNearestTrails(wx, wz);
        let hitOtherTrail = false;
        for (let m = 0; m < nCount; m++) {
          if (_nearTrailIdx[m] !== trailIdx && _nearDist[m] < trails[_nearTrailIdx[m]].width * .62 + 1.8) {
            hitOtherTrail = true;
            break;
          }
        }
        if (hitOtherTrail) continue;
        allMarkers.push({
          pos: new THREE.Vector3(wx, baseTrailHeight(wx, wz) + .1, wz),
          yaw: Math.atan2(-tr.tangents[i].x, -tr.tangents[i].z),
        });
      }
    }
  });
  const markers = new THREE.InstancedMesh(markerGeo, markerMat, allMarkers.length);
  allMarkers.forEach((m, i) => {
    dummy.position.copy(m.pos);
    dummy.rotation.set(0, m.yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    markers.setMatrixAt(i, dummy.matrix);
  });
  group.add(markers);

  // Blueprint Wood & Rock Materials
  const bridgeWood = materialFactory(0x9a734b, 'wood');
  const bridgeRailMat = materialFactory(0x523e2d, 'wood');
  const rockMat = materialFactory(0x79848a, 'rock');
  const slabMat = materialFactory(0x6d787e, 'rock');

  function nearBypass(x: number, z: number, clearance = 9.5): boolean {
    const nCount = queryNearestTrails(x, z);
    for (let m = 0; m < nCount; m++) {
      if (_nearDist[m] > 52) break;
      const tr = trails[_nearTrailIdx[m]];
      if (tr.optFeatures.length === 0) continue;
      const k = _nearSampleIdx[m];
      const along = k * tr.ds;
      const signedLat = (x - tr.centers[k].x) * tr.rights[k].x + (z - tr.centers[k].z) * tr.rights[k].z;
      for (let oi = 0; oi < tr.optFeatures.length; oi++) {
        const opt = tr.optFeatures[oi];
        if (Math.abs(along - opt.centerS) <= opt.halfSpan + 5) {
          const bell = bLineBell(along, opt.centerS, opt.coreHalf, opt.halfSpan);
          if (opt.hasBypass) {
            const bLat = opt.bOffset * bell;
            if (Math.abs(signedLat - bLat) < clearance) return true;
          }
          if (opt.hardOnSide) {
            const sLat = opt.sideOffset * bell;
            if (Math.abs(signedLat - sLat) < clearance) return true;
          }
        }
      }
    }
    return false;
  }

  function isClearOfTrailsAndParks(px: number, pz: number, extraClear = 2.2): boolean {
    const nCount = queryNearestTrails(px, pz);
    for (let m = 0; m < nCount; m++) {
      if (_nearDist[m] <= trails[_nearTrailIdx[m]].width * .5 + extraClear) return false;
    }
    if (nearBypass(px, pz, 3.8 + extraClear)) return false;
    if (Math.abs(pz - bridgeZ) < bridgeHalfL + 3) return false;
    if (Math.hypot(px, pz) < 11) return false;
    if (Math.hypot(px - PARK_X, pz - PARK_Z) < 130) {
      const oz = THREE.MathUtils.clamp(pz - PUMP_Z, -PUMP_HALF_S, PUMP_HALF_S);
      if (Math.abs(Math.hypot(px - PUMP_X, (pz - PUMP_Z) - oz) - PUMP_R) < 6.8 + extraClear * .5) return false;
      if (px >= 344 - extraClear && px <= 372 + extraClear && pz <= -1445 + extraClear && pz >= -1498 - extraClear) return false;
      if (Math.abs(px - 377) < 3.6 + extraClear && pz <= -1512 + extraClear && pz >= -1586 - extraClear) return false;
      if (Math.abs(px - 256) < 4.8 + extraClear && pz <= -1532 + extraClear && pz >= -1614 - extraClear) return false;
      if (Math.abs(px - 326) < 5.6 + extraClear && pz <= -1554 + extraClear && pz >= -1582 - extraClear) return false;
      if (px >= 385 && px <= 402 + extraClear && pz <= -1520 && pz >= -1580) return false;
    }
    if (Math.abs(px - BASE_X) < 120 && pz < -1798 && pz > -2060) {
      if (px > -47 && px < 47 && pz < -1799 && pz > -2008) return false;
      for (let li = 0; li < basePumpLoops.length; li++) {
        const loop = basePumpLoops[li];
        const hit = nearestPumpPoint(loop, px, pz);
        if (hit.distSq < (loop.width * .5 + 2.8 + extraClear) ** 2) return false;
      }
    }
    return true;
  }

  // Hidden Easter Eggs tucked off-tread along hard trails (black / pro).
  // Deliberately kept OUT of `landmarks` so they never show up on the mini-map or teleport list.
  type EggPlacement = {
    id: string;
    name: string;
    tr: BuiltTrail;
    frac: number;
    side: 1 | -1;
    dist: number;
    x: number;
    z: number;
    yaw: number;
    sideChosen: 1 | -1;
  };
  const eggSpecs: Array<{ id: string; name: string; tr: BuiltTrail; frac: number; side: 1 | -1; dist: number }> = [
    { id: 'egg_golden_bike', name: 'GOLDEN BIKE SHRINE', tr: shadowTrail, frac: .42, side: -1, dist: 14.5 },
    { id: 'egg_ramen_cart', name: 'SUMMIT TEA & RAMEN CART', tr: sunriseTrail, frac: .52, side: 1, dist: 15.0 },
    { id: 'egg_ufo', name: 'CRASHED SAUCER CLEARING', tr: westCanyonTrail, frac: .38, side: -1, dist: 15.5 },
    { id: 'egg_builder_stash', name: 'TRAIL BUILDER STASH', tr: eastBluffTrail, frac: .48, side: 1, dist: 16.5 },
    { id: 'egg_yeti_camp', name: 'SASQUATCH BASECAMP', tr: nwGlacierTrail, frac: .56, side: -1, dist: 19.0 },
    { id: 'egg_spirit_bell', name: 'SPIRIT BELL OVERHANG', tr: neBluffTrail, frac: .41, side: 1, dist: 15.0 },
    { id: 'egg_giant_duck', name: 'GOLDEN DUCKY SPRING', tr: eastTrail, frac: .57, side: -1, dist: 15.0 },
    { id: 'egg_boombox_deck', name: 'GLACIER LO-FI DECK', tr: glacierWestTrail, frac: .64, side: 1, dist: 15.0 },
  ];
  const eggPlacements: EggPlacement[] = [];
  const easterEggs: EasterEgg[] = [];
  const eggPatchOffsets = [-4.2, 0, 4.2];
  for (const spec of eggSpecs) {
    let bestScore = Infinity;
    let px = 0, pz = 0, yaw = 0, padY = 0;
    let sideChosen: 1 | -1 = spec.side;
    let distChosen = spec.dist;
    let fracChosen = spec.frac;
    let found = false;

    for (const fOff of [0, .02, -.02, .04, -.04, .06, -.06]) {
      const fTry = THREE.MathUtils.clamp(spec.frac + fOff, .12, .88);
      const idx = THREE.MathUtils.clamp(Math.floor(spec.tr.count * fTry), 4, spec.tr.count - 4);
      const c = spec.tr.centers[idx], t = spec.tr.tangents[idx], r = spec.tr.rights[idx];
      const yTrail = c.y;
      const candYaw = Math.atan2(-t.x, -t.z);
      for (const sTry of [spec.side, -spec.side as 1 | -1]) {
        for (const dTry of [spec.dist, Math.max(12.2, spec.dist - 2.2), spec.dist + 2.5, spec.dist + 5.0]) {
          const cx = c.x + r.x * sTry * dTry;
          const cz = c.z + r.z * sTry * dTry;
          if (!isClearOfTrailsAndParks(cx, cz, 5.2)) continue;
          if (Math.hypot(cx - PARK_X, cz - PARK_Z) < 130) continue;
          if (Math.abs(cz - bridgeZ) < 38) continue;
          let lo = Infinity, hi = -Infinity;
          for (const ox of eggPatchOffsets) {
            for (const oz of eggPatchOffsets) {
              const hy = baseTrailHeight(cx + ox, cz + oz);
              if (hy < lo) lo = hy;
              if (hy > hi) hi = hy;
            }
          }
          const cy = baseTrailHeight(cx, cz);
          const span = hi - lo;
          const elevDiff = Math.abs(cy - yTrail);
          const score = span + elevDiff * 0.48 + Math.abs(fOff) * 45 + (dTry - 12.2) * 0.14;
          if (score < bestScore) {
            bestScore = score;
            px = cx; pz = cz; yaw = candYaw; sideChosen = sTry; distChosen = dTry; fracChosen = fTry;
            const avgCross = (
              cy
              + baseTrailHeight(cx + 2.4, cz)
              + baseTrailHeight(cx - 2.4, cz)
              + baseTrailHeight(cx, cz + 2.4)
              + baseTrailHeight(cx, cz - 2.4)
            ) / 5;
            // Slightly tuck alcove height toward trail elevation so eggs feel nestled into the hillside
            padY = THREE.MathUtils.lerp(avgCross, yTrail, 0.22);
            found = true;
          }
        }
      }
    }
    if (!found) {
      const idx = THREE.MathUtils.clamp(Math.floor(spec.tr.count * spec.frac), 4, spec.tr.count - 4);
      const c = spec.tr.centers[idx], t = spec.tr.tangents[idx], r = spec.tr.rights[idx];
      px = c.x + r.x * spec.side * spec.dist;
      pz = c.z + r.z * spec.side * spec.dist;
      yaw = Math.atan2(-t.x, -t.z);
      padY = baseTrailHeight(px, pz);
    }
    const innerR = (spec.id === 'egg_ufo' || spec.id === 'egg_giant_duck') ? 5.8 : 5.2;
    eggPads.push({ x: px, z: pz, y: padY, innerR, outerR: 15.0 });
    eggPlacements.push({ ...spec, frac: fracChosen, dist: distChosen, x: px, z: pz, yaw, sideChosen });
    easterEggs.push({ id: spec.id, name: spec.name, x: px, z: pz, radius: 22 });
  }
  function nearEasterEgg(px: number, pz: number, clearRadius = 10.5): boolean {
    const rSq = clearRadius * clearRadius;
    for (let i = 0; i < eggPlacements.length; i++) {
      const e = eggPlacements[i];
      if ((px - e.x) ** 2 + (pz - e.z) ** 2 < rSq) return true;
    }
    return false;
  }

  function sampleTrailAt(tr: BuiltTrail, s: number, outC: THREE.Vector3, outT: THREE.Vector3, outR: THREE.Vector3) {
    const f = THREE.MathUtils.clamp(s / tr.ds, 0, tr.count - 1);
    const i0 = Math.floor(f), u = f - i0;
    outC.copy(tr.centers[i0]).lerp(tr.centers[i0 + 1], u);
    outT.copy(tr.tangents[i0]).lerp(tr.tangents[i0 + 1], u).normalize();
    outR.copy(tr.rights[i0]).lerp(tr.rights[i0 + 1], u).normalize();
  }
  const _tc = new THREE.Vector3(), _tt = new THREE.Vector3(), _tr = new THREE.Vector3();

  // Queue of structural solid colliders registered once colliderGrid is initialized
  const pendingPropColliders: Array<{ x: number; z: number; radius: number; kind: 'tree' | 'rock' }> = [];

  // Build an exact 4-corner-fitted timber slat flush against baseTrailHeight (zero floating/sunk corners)
  function buildFittedWallSlat(
    ax: number, az: number, ay: number,
    bx: number, bz: number, by: number,
    cx: number, cz: number, cy: number,
    dx: number, dz: number, dy: number,
    thickness: number,
    mat: THREE.Material,
  ): THREE.Mesh {
    const t = thickness;
    const verts = new Float32Array([
      // Top face (a, b, c, d)
      ax, ay, az,  bx, by, bz,  cx, cy, cz,  dx, dy, dz,
      // Bottom face (a, b, c, d lowered)
      ax, ay - t, az,  bx, by - t, bz,  cx, cy - t, cz,  dx, dy - t, dz,
    ]);
    const idx = [
      0, 2, 1,  0, 3, 2, // top
      4, 5, 6,  4, 6, 7, // bottom
      0, 1, 5,  0, 5, 4, // edge ab
      2, 3, 7,  2, 7, 6, // edge cd
      1, 2, 6,  1, 6, 5, // edge bc
      3, 0, 4,  3, 4, 7, // edge da
    ];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    if (mat.side !== THREE.DoubleSide) mat.side = THREE.DoubleSide;
    return new THREE.Mesh(geo, mat);
  }

  // Blueprint #7: Curved Timber Wallrides 4-corner flush-fitted to exact terrain + grounded posts + solid back wall
  for (const wr of wallrides) {
    const tr = wr.trail;
    const centerS = wr.frac * tr.length;
    const wallGroup = new THREE.Group();
    wallGroup.name = 'Blueprint wallride';
    const loLat = 1.8, hiLat = 5.2;
    const halfD = .58;
    let slatIdx = 0;
    for (let ds = -wr.span * .44; ds <= wr.span * .44; ds += 1.10) {
      sampleTrailAt(tr, centerS + ds - halfD, _tc, _tt, _tr);
      const aX = _tc.x + _tr.x * wr.side * loLat, aZ = _tc.z + _tr.z * wr.side * loLat;
      const bX = _tc.x + _tr.x * wr.side * hiLat, bZ = _tc.z + _tr.z * wr.side * hiLat;
      const aY = baseTrailHeight(aX, aZ) + .08;
      const bY = baseTrailHeight(bX, bZ) + .08;
      sampleTrailAt(tr, centerS + ds + halfD, _tc, _tt, _tr);
      const dX = _tc.x + _tr.x * wr.side * loLat, dZ = _tc.z + _tr.z * wr.side * loLat;
      const cX = _tc.x + _tr.x * wr.side * hiLat, cZ = _tc.z + _tr.z * wr.side * hiLat;
      const dY = baseTrailHeight(dX, dZ) + .08;
      const cY = baseTrailHeight(cX, cZ) + .08;
      const slat = buildFittedWallSlat(aX, aZ, aY, bX, bZ, bY, cX, cZ, cY, dX, dZ, dY, .20, bridgeWood);
      wallGroup.add(slat);
      // Grounded rear framing post tucked cleanly behind/below top edge + diagonal knee brace + solid rear bumper
      sampleTrailAt(tr, centerS + ds, _tc, _tt, _tr);
      const loMidX = _tc.x + _tr.x * wr.side * loLat, loMidZ = _tc.z + _tr.z * wr.side * loLat;
      const hiMidX = _tc.x + _tr.x * wr.side * hiLat, hiMidZ = _tc.z + _tr.z * wr.side * hiLat;
      const yLo = baseTrailHeight(loMidX, loMidZ);
      const yHi = baseTrailHeight(hiMidX, hiMidZ);
      if (slatIdx % 3 === 0) {
        const yaw = Math.atan2(-_tt.x, -_tt.z);
        const backX = _tc.x + _tr.x * wr.side * (hiLat + .26), backZ = _tc.z + _tr.z * wr.side * (hiLat + .26);
        const groundBack = baseTrailHeight(backX, backZ);
        const postTop = yHi - .28;
        const postBot = Math.min(yLo, groundBack) - 1.4;
        const postH = Math.max(1.8, postTop - postBot);
        const post = new THREE.Mesh(new THREE.BoxGeometry(.22, postH, .22), bridgeRailMat);
        post.position.set(backX, (postTop + postBot) * .5, backZ);
        wallGroup.add(post);
        if (postTop - yLo > .9) {
          const braceX = backX + _tr.x * wr.side * .65, braceZ = backZ + _tr.z * wr.side * .65;
          const braceTop = postTop - .35;
          const braceBot = Math.min(yLo, baseTrailHeight(braceX, braceZ)) - 1.0;
          const braceLen = Math.max(1.4, Math.hypot(.8, braceTop - braceBot));
          const brace = new THREE.Mesh(new THREE.BoxGeometry(.16, braceLen, .16), bridgeRailMat);
          brace.position.set(braceX, (braceTop + braceBot) * .5, braceZ);
          brace.rotation.set(0, yaw, -wr.side * .48, 'YXZ');
          wallGroup.add(brace);
          pendingPropColliders.push({ x: backX + _tr.x * wr.side * .50, z: backZ + _tr.z * wr.side * .50, radius: .55, kind: 'rock' });
        }
      }
      slatIdx++;
    }
    group.add(wallGroup);
  }

  const featureGoldMat = flatMaterial(0xf4cb72);
  const featureOrangeMat = flatMaterial(0xe97843);

  // Blueprint #5: Wooden Drops (exact collinear deck matching dropDecks height(), grounded posts, knee braces, bold gold launch lip)
  function addWoodenDrop(opt: OptionalFeature) {
    const tr = opt.trail;
    const idx = Math.floor(tr.count * opt.frac);
    const c = tr.centers[idx], t = tr.tangents[idx], r = tr.rights[idx];
    const yaw = Math.atan2(-t.x, -t.z);
    const cx = c.x + r.x * opt.sideOffset, cz = c.z + r.z * opt.sideOffset;
    const lipY = baseTrailHeight(cx, cz);
    const rearZ = 3.1;
    const fwdZ = -2.89;
    const halfW = 2.40;
    const topOff = .21;
    const rearY = baseTrailHeight(cx - t.x * rearZ, cz - t.z * rearZ) - lipY - .14;
    const rearRotX = Math.atan2(-rearY, rearZ);
    // Register solid deck surface so physics height() matches the exact plank tops (0.00m error)
    dropDecks.push({ ox: cx, oz: cz, tx: t.x, tz: t.z, rx: r.x, rz: r.z, lipY, rearZ, rearY, fwdZ, halfW, topOff });
    const dropGroup = new THREE.Group();
    dropGroup.position.set(cx, lipY, cz);
    dropGroup.rotation.y = yaw;
    dropGroup.name = 'Blueprint wooden drop';
    // Plank deck (4.8m wide, collinear rear entry ramp meeting flat cantilevered launch lip)
    for (let z = -2.55; z <= rearZ; z += .70) {
      const localTopY = z < 0 ? topOff : rearY * (z / rearZ) + topOff;
      const plank = new THREE.Mesh(new THREE.BoxGeometry(halfW * 2, .18, .66), bridgeWood);
      plank.position.set(0, localTopY - .09, z);
      plank.rotation.x = z < 0 ? 0 : rearRotX;
      dropGroup.add(plank);
    }
    // Bold high-visibility gold coping lip & collinear orange side kerb rails
    const lipCoping = new THREE.Mesh(new THREE.BoxGeometry(halfW * 2 + .15, .24, .34), featureGoldMat);
    lipCoping.position.set(0, topOff - .12, -2.72);
    dropGroup.add(lipCoping);
    const rearLen = Math.hypot(rearZ, rearY);
    for (const sx of [-2.35, 2.35]) {
      const fwdTrim = new THREE.Mesh(new THREE.BoxGeometry(.20, .22, 2.86), featureOrangeMat);
      fwdTrim.position.set(sx, topOff - .07, -1.43);
      dropGroup.add(fwdTrim);
      const rearTrim = new THREE.Mesh(new THREE.BoxGeometry(.20, .22, rearLen + .15), featureOrangeMat);
      rearTrim.position.set(sx, rearY * .5 + topOff - .07, rearZ * .5);
      rearTrim.rotation.x = rearRotX;
      dropGroup.add(rearTrim);
    }
    // 2 longitudinal slope-aligned stringers + 4 dynamic grounded framing posts + diagonal knee braces
    for (const sx of [-1.95, 1.95]) {
      const fwdStringer = new THREE.Mesh(new THREE.BoxGeometry(.26, .34, 2.75), bridgeRailMat);
      fwdStringer.position.set(sx, topOff - .34, -1.35);
      dropGroup.add(fwdStringer);
      const rearStringer = new THREE.Mesh(new THREE.BoxGeometry(.26, .34, rearLen + .25), bridgeRailMat);
      rearStringer.position.set(sx, rearY * .5 + topOff - .34, rearZ * .5);
      rearStringer.rotation.x = rearRotX;
      dropGroup.add(rearStringer);
      for (const sz of [-.35, 1.95]) {
        const px = cx + r.x * sx - t.x * sz, pz = cz + r.z * sx - t.z * sz;
        const groundY = baseTrailHeight(px, pz);
        const deckLocalY = sz < 0 ? topOff : rearY * (sz / rearZ) + topOff;
        const topLocalY = deckLocalY - .30;
        const botLocalY = (groundY - lipY) - 2.6;
        const postH = Math.max(4.4, topLocalY - botLocalY);
        const post = new THREE.Mesh(new THREE.BoxGeometry(.28, postH, .28), bridgeRailMat);
        post.position.set(sx, topLocalY - postH * .5, sz);
        dropGroup.add(post);
        const brace = new THREE.Mesh(new THREE.BoxGeometry(.18, 2.2, .18), bridgeRailMat);
        brace.position.set(sx, topLocalY - 1.15, sz - .55);
        brace.rotation.x = .55;
        dropGroup.add(brace);
      }
    }
    // Cross-brace between front posts (under cantilevered lip)
    const xBrace = new THREE.Mesh(new THREE.BoxGeometry(4.3, .20, .20), bridgeRailMat);
    xBrace.position.set(0, -1.65, -.35);
    xBrace.rotation.z = .35;
    dropGroup.add(xBrace);
    group.add(dropGroup);
  }

  // Blueprint #4: Ladder Bridges & Skinnies (split cedar decking, stringers, sunk posts, cross-bracing)
  function addLadderBridge(center: THREE.Vector3, tangent: THREE.Vector3, width: number, spanCount: number, stepLen: number, elevated = 0) {
    const yaw = Math.atan2(-tangent.x, -tangent.z);
    const ladder = new THREE.Group();
    ladder.name = 'Blueprint ladder bridge';
    const right = new THREE.Vector3(-tangent.z, 0, tangent.x).normalize();
    for (let k = -spanCount; k <= spanCount; k++) {
      const dist = k * stepLen;
      const px = center.x + tangent.x * dist, pz = center.z + tangent.z * dist;
      const py = baseTrailHeight(px, pz) + elevated;
      // Split cedar planks with visible drainage spacing (top flush with ride surface)
      const plank = new THREE.Mesh(new THREE.BoxGeometry(width, .16, stepLen * .80), bridgeWood);
      plank.position.set(px, py - .02, pz);
      plank.rotation.y = yaw;
      ladder.add(plank);
      if (k % 3 === 0) {
        for (const side of [-1, 1]) {
          const pxPost = px + right.x * side * (width * .42), pzPost = pz + right.z * side * (width * .42);
          const topY = Math.min(py, baseTrailHeight(pxPost, pzPost)) - .14;
          const post = new THREE.Mesh(new THREE.BoxGeometry(.20, 2.4, .20), bridgeRailMat);
          post.position.set(pxPost, topY - 1.2, pzPost);
          ladder.add(post);
        }
        // X cross-bracing beneath stringers
        const brace = new THREE.Mesh(new THREE.BoxGeometry(width * .95, .12, .12), bridgeRailMat);
        brace.position.set(px, py - .8, pz);
        brace.rotation.set(0, yaw, .42, 'YXZ');
        ladder.add(brace);
      }
    }
    group.add(ladder);
  }
  // Non-optional creek & traverse wooden bridges
  addLadderBridge(westBridge2Pt, westBridge2Tan, 2.8, 6, 1.3, 0);
  addLadderBridge(westTimberPt, westTimberTan, 3.4, 8, 1.35, 0);
  addLadderBridge(riverSkinnyPt, riverSkinnyTan, 1.45, 6, 1.2, .02);
  addLadderBridge(eastBluffBridgePt, eastBluffBridgeTan, 3.0, 6, 1.3, 0);
  addLadderBridge(woodsBridgePt, woodsBridgeTan, 3.0, 6, 1.3, 0);
  addLadderBridge(neBluffBridgePt, neBluffBridgeTan, 3.0, 6, 1.3, 0);
  addLadderBridge(innerWestBridgePt, innerWestBridgeTan, 3.0, 6, 1.3, 0);
  addLadderBridge(lowerWestSkinnyPt, lowerWestSkinnyTan, 1.55, 6, 1.25, .02);

  // A/B Line Split Signposts + New Feature 3D Builders
  const proBlackMat = flatMaterial(0xe97843);
  const proDoubleMat = flatMaterial(0xd86246);
  const bypassGreenMat = flatMaterial(0x589b6e);
  const splitBoardMat = materialFactory(0x28353b, 'wood');
  const rootMat = materialFactory(0x5f432b, 'wood');
  const cedarLogMat = materialFactory(0x88613c, 'wood');

  function addSplitSign(opt: OptionalFeature) {
    const tr = opt.trail;
    const leadS = (opt.hasBypass || opt.hardOnSide)
      ? Math.max(4, opt.centerS - opt.halfSpan - 2.5)
      : Math.max(4, opt.centerS - 18);
    const idx = THREE.MathUtils.clamp(Math.round(leadS / tr.ds), 0, tr.count);
    const c = tr.centers[idx], t = tr.tangents[idx], r = tr.rights[idx];
    const hw = tr.width * .5;
    let sx = 0, sz = 0, placed = false;
    const candidates = [
      opt.bSide * (hw + 3.8),
      opt.bSide * (hw + 5.2),
      opt.bSide * (hw + 6.6),
      -opt.bSide * (hw + 3.8),
      -opt.bSide * (hw + 5.2),
    ];
    for (const lat of candidates) {
      const cx = c.x + r.x * lat, cz = c.z + r.z * lat;
      if (isClearOfTrailsAndParks(cx, cz, 3.5)) {
        sx = cx; sz = cz; placed = true;
        break;
      }
    }
    if (!placed) return;
    const sy = baseTrailHeight(sx, sz);
    const yaw = Math.atan2(-t.x, -t.z);
    const sign = new THREE.Group();
    sign.position.set(sx, sy, sz);
    sign.rotation.y = yaw;
    sign.name = `Split sign ${opt.kind}`;
    const post = new THREE.Mesh(new THREE.BoxGeometry(.16, 2.35, .16), bridgeRailMat);
    post.position.y = 1.18;
    sign.add(post);
    const isHard =
      opt.kind === 'gap' || opt.kind === 'drop' || opt.kind === 'skybridge' || opt.kind === 'sharkfin'
      || opt.kind === 'rocksteps' || opt.kind === 'stepup' || opt.kind === 'stepdown'
      || opt.kind === 'chute' || opt.kind === 'rockslab';
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(1.15, .42, .10), splitBoardMat);
    topBar.position.set(0, 2.05, 0);
    sign.add(topBar);
    if (opt.hardOnSide) {
      // Easy trail: green main flow straight ahead, hard black/pro bonus line angled off to the side
      const mainGreen = new THREE.Mesh(new THREE.BoxGeometry(1.05, .18, .12), bypassGreenMat);
      mainGreen.position.set(0, 2.05, 0);
      sign.add(mainGreen);
      const sideHardBar = new THREE.Mesh(new THREE.BoxGeometry(1.08, .36, .10), isHard ? proDoubleMat : proBlackMat);
      sideHardBar.position.set(opt.bSide * .22, 1.56, .08);
      sideHardBar.rotation.y = -opt.bSide * .34;
      sign.add(sideHardBar);
    } else if (!opt.hasBypass) {
      // Committed Pro Double-Black feature: mandatory main-line warning badge, zero green bypass
      const proTop = new THREE.Mesh(new THREE.BoxGeometry(1.05, .18, .12), proDoubleMat);
      proTop.position.set(0, 2.05, 0);
      sign.add(proTop);
      const proWarn = new THREE.Mesh(new THREE.BoxGeometry(.96, .34, .10), proDoubleMat);
      proWarn.position.set(0, 1.56, 0);
      sign.add(proWarn);
    } else {
      // Black/Pro A/B split: hard feature straight, green bypass angled out
      const topStrip = new THREE.Mesh(new THREE.BoxGeometry(1.05, .16, .12), isHard ? proDoubleMat : proBlackMat);
      topStrip.position.set(0, 2.05, 0);
      sign.add(topStrip);
      const botBar = new THREE.Mesh(new THREE.BoxGeometry(1.05, .36, .10), bypassGreenMat);
      botBar.position.set(opt.bSide * .22, 1.56, .08);
      botBar.rotation.y = -opt.bSide * .34;
      sign.add(botBar);
    }
    group.add(sign);
  }

  function addLogRide(opt: OptionalFeature) {
    const tr = opt.trail;
    const logGroup = new THREE.Group();
    logGroup.name = 'Peeled Cedar Log Ride';
    const step = 1.65;
    for (let ds = -11.0; ds <= 11.0; ds += step) {
      const s = opt.centerS + ds;
      const f = THREE.MathUtils.clamp(s / tr.ds, 0, tr.count - 1);
      const i0 = Math.floor(f), u = f - i0;
      const c = tr.centers[i0].clone().lerp(tr.centers[i0 + 1], u);
      const t = tr.tangents[i0].clone().lerp(tr.tangents[i0 + 1], u).normalize();
      const r = tr.rights[i0].clone().lerp(tr.rights[i0 + 1], u).normalize();
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      c.addScaledVector(r, opt.sideOffset * bell);
      const yaw = Math.atan2(-t.x, -t.z);
      const yCur = Math.max(c.y, baseTrailHeight(c.x, c.z)) + logRideProfile(s, opt.centerS, opt.height);
      const sNext = Math.min(tr.length, s + step);
      const fN = THREE.MathUtils.clamp(sNext / tr.ds, 0, tr.count - 1);
      const iN = Math.floor(fN), uN = fN - iN;
      const cN = tr.centers[iN].clone().lerp(tr.centers[iN + 1], uN);
      const rN = tr.rights[iN].clone().lerp(tr.rights[iN + 1], uN).normalize();
      const bellN = opt.hardOnSide ? bLineBell(sNext, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      cN.addScaledVector(rN, opt.sideOffset * bellN);
      const yNext = Math.max(cN.y, baseTrailHeight(cN.x, cN.z)) + logRideProfile(sNext, opt.centerS, opt.height);
      const pitch = Math.atan2(yNext - yCur, step);

      const logSeg = new THREE.Mesh(new THREE.CylinderGeometry(.56, .58, step * 1.06, 9), cedarLogMat);
      logSeg.position.set(c.x, yCur - .46, c.z);
      logSeg.rotation.set(Math.PI * .5 + pitch, yaw, 0, 'YXZ');
      logGroup.add(logSeg);

      const tread = new THREE.Mesh(new THREE.BoxGeometry(1.18, .12, step * 1.04), bridgeWood);
      tread.position.set(c.x, yCur + .02, c.z);
      tread.rotation.set(pitch, yaw, 0, 'YXZ');
      logGroup.add(tread);

      if (Math.abs(Math.round(ds / step)) % 2 === 0 && Math.abs(ds) < 8.5) {
        for (const side of [-.52, .52]) {
          const cradle = new THREE.Mesh(new THREE.BoxGeometry(.22, 1.35, .22), bridgeRailMat);
          cradle.position.set(c.x + r.x * side, yCur - .75, c.z + r.z * side);
          cradle.rotation.set(0, yaw, side * .55, 'YXZ');
          logGroup.add(cradle);
        }
      }
    }
    group.add(logGroup);
  }

  function addSkyBridge(opt: OptionalFeature) {
    const tr = opt.trail;
    const sky = new THREE.Group();
    sky.name = 'North-Shore Sky-Bridge';
    const step = .95;
    let bentCount = 0;
    for (let ds = -20.5; ds <= 20.5; ds += step) {
      const s = opt.centerS + ds;
      const f = THREE.MathUtils.clamp(s / tr.ds, 0, tr.count - 1);
      const i0 = Math.floor(f), u = f - i0;
      const c = tr.centers[i0].clone().lerp(tr.centers[i0 + 1], u);
      const t = tr.tangents[i0].clone().lerp(tr.tangents[i0 + 1], u).normalize();
      const r = tr.rights[i0].clone().lerp(tr.rights[i0 + 1], u).normalize();
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      c.addScaledVector(r, opt.sideOffset * bell);
      const yaw = Math.atan2(-t.x, -t.z);
      const endFade = Math.abs(ds) > 17.5 ? (Math.abs(ds) - 17.5) / 3.0 * .14 : 0;
      const gullyEnv = 1 - smooth(4, 13, Math.abs(ds));
      const baseRef = Math.max(c.y, baseTrailHeight(c.x, c.z) + 1.45 * gullyEnv);
      const deckY = baseRef + skyBridgeDeckProfile(s, opt.centerS, opt.height) - endFade;
      const sNext = Math.min(tr.length, s + step);
      const fN = THREE.MathUtils.clamp(sNext / tr.ds, 0, tr.count - 1);
      const iN = Math.floor(fN), uN = fN - iN;
      const cN = tr.centers[iN].clone().lerp(tr.centers[iN + 1], uN);
      const rN = tr.rights[iN].clone().lerp(tr.rights[iN + 1], uN).normalize();
      const bellN = opt.hardOnSide ? bLineBell(sNext, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      cN.addScaledVector(rN, opt.sideOffset * bellN);
      const endFadeN = Math.abs(ds + step) > 17.5 ? (Math.abs(ds + step) - 17.5) / 3.0 * .14 : 0;
      const gullyEnvN = 1 - smooth(4, 13, Math.abs(ds + step));
      const baseRefN = Math.max(cN.y, baseTrailHeight(cN.x, cN.z) + 1.45 * gullyEnvN);
      const deckYNext = baseRefN + skyBridgeDeckProfile(sNext, opt.centerS, opt.height) - endFadeN;
      const pitch = Math.atan2(deckYNext - deckY, step);

      const isThreshold = Math.abs(ds) > 18.8;
      const plank = new THREE.Mesh(new THREE.BoxGeometry(3.45, .22, step * 1.06), isThreshold ? featureGoldMat : bridgeWood);
      plank.position.set(c.x, deckY - .01, c.z);
      plank.rotation.set(pitch, yaw, 0, 'YXZ');
      sky.add(plank);

      for (const side of [-1.62, 1.62]) {
        const kerb = new THREE.Mesh(new THREE.BoxGeometry(.22, .20, step * 1.06), isThreshold ? featureGoldMat : bridgeRailMat);
        kerb.position.set(c.x + r.x * side, deckY + .11, c.z + r.z * side);
        kerb.rotation.set(pitch, yaw, 0, 'YXZ');
        sky.add(kerb);
      }

      bentCount++;
      if (bentCount % 4 === 0 && Math.abs(ds) < 17.5) {
        const groundY = Math.min(
          baseTrailHeight(c.x, c.z),
          baseTrailHeight(c.x + r.x * 1.35, c.z + r.z * 1.35),
          baseTrailHeight(c.x - r.x * 1.35, c.z - r.z * 1.35),
        );
        const dropH = Math.max(2.2, deckY - groundY + 1.8);
        for (const side of [-1.35, 1.35]) {
          const post = new THREE.Mesh(new THREE.BoxGeometry(.28, dropH, .28), bridgeRailMat);
          post.position.set(c.x + r.x * side, deckY - dropH * .5 - .10, c.z + r.z * side);
          sky.add(post);
        }
        const xBrace = new THREE.Mesh(new THREE.BoxGeometry(2.85, .18, .18), bridgeRailMat);
        xBrace.position.set(c.x, deckY - Math.min(2.2, dropH * .45) - .10, c.z);
        xBrace.rotation.set(0, yaw, .44, 'YXZ');
        sky.add(xBrace);
        const xBrace2 = new THREE.Mesh(new THREE.BoxGeometry(2.85, .18, .18), bridgeRailMat);
        xBrace2.position.set(c.x, deckY - Math.min(2.2, dropH * .45) - .10, c.z);
        xBrace2.rotation.set(0, yaw, -.44, 'YXZ');
        sky.add(xBrace2);
      }
    }
    group.add(sky);
  }

  const rockSlabGeo = new THREE.IcosahedronGeometry(1, 0);
  function addRockSteps(opt: OptionalFeature) {
    const tr = opt.trail;
    const stepsGroup = new THREE.Group();
    stepsGroup.name = 'Terraced Rock & Root Step-Downs';
    for (let tier = 0; tier < 4; tier++) {
      const s = opt.centerS - 8.2 + tier * 5.4;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const y = baseTrailHeight(_tc.x, _tc.z);
      for (const lat of [-1.45, 0, 1.45]) {
        const sx = _tc.x + _tr.x * lat, sz = _tc.z + _tr.z * lat;
        const slab = new THREE.Mesh(new THREE.BoxGeometry(2.15, .95, 2.3), slabMat);
        slab.position.set(sx, baseTrailHeight(sx, sz) - .34, sz);
        slab.rotation.set(Math.atan(_tt.y) * .7 + .06, yaw + lat * .12, lat * .05, 'YXZ');
        stepsGroup.add(slab);
      }
      const rootLog = new THREE.Mesh(new THREE.CylinderGeometry(.22, .25, 5.2, 7), rootMat);
      rootLog.position.set(_tc.x + _tt.x * 1.4, y - .05, _tc.z + _tt.z * 1.4);
      rootLog.rotation.set(0, yaw, Math.PI * .5, 'YXZ');
      stepsGroup.add(rootLog);
      for (const side of [-2.4, 2.4]) {
        const anchor = new THREE.Mesh(rockSlabGeo, rockMat);
        anchor.position.set(_tc.x + _tr.x * side, y + .25, _tc.z + _tr.z * side);
        anchor.scale.set(1.0, .65, 1.0);
        stepsGroup.add(anchor);
      }
    }
    group.add(stepsGroup);
  }

  function addCanyonGapVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const gapGroup = new THREE.Group();
    gapGroup.name = 'Canyon Gap Jump';
    const lipS = opt.centerS - opt.gapLen * .5;
    let stepIdx = 0;
    for (let d = -7.4; d <= 0; d += .78) {
      const s = lipS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      _tc.addScaledVector(_tr, opt.sideOffset);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const yPrev = baseTrailHeight(_tc.x - _tt.x * .39, _tc.z - _tt.z * .39);
      const yCur = baseTrailHeight(_tc.x, _tc.z);
      const fwdStep = Math.min(.39, Math.max(.02, lipS - s));
      const yNext = baseTrailHeight(_tc.x + _tt.x * fwdStep, _tc.z + _tt.z * fwdStep);
      const pitch = Math.atan2(yNext - yPrev, .39 + fwdStep);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(5.2, .18, .70), bridgeWood);
      plank.position.set(_tc.x, yCur - .02, _tc.z);
      plank.rotation.set(pitch, yaw, 0, 'YXZ');
      gapGroup.add(plank);
      for (const side of [-2.42, 2.42]) {
        const kerb = new THREE.Mesh(new THREE.BoxGeometry(.22, .26, .80), bridgeRailMat);
        kerb.position.set(_tc.x + _tr.x * side, yCur + .04, _tc.z + _tr.z * side);
        kerb.rotation.set(pitch, yaw, 0, 'YXZ');
        gapGroup.add(kerb);
      }
      if (d > -2.6 && stepIdx % 2 === 0) {
        for (const sx of [-2.2, 2.2]) {
          const pxPost = _tc.x + _tr.x * sx, pzPost = _tc.z + _tr.z * sx;
          const topY = Math.min(yCur, baseTrailHeight(pxPost, pzPost)) - .14;
          const post = new THREE.Mesh(new THREE.BoxGeometry(.26, 4.5, .26), bridgeRailMat);
          post.position.set(pxPost, topY - 2.25, pzPost);
          gapGroup.add(post);
        }
      }
      stepIdx++;
    }
    sampleTrailAt(tr, lipS, _tc, _tt, _tr);
    _tc.addScaledVector(_tr, opt.sideOffset);
    const coping = new THREE.Mesh(new THREE.BoxGeometry(5.3, .24, .34), proDoubleMat);
    coping.position.set(_tc.x, baseTrailHeight(_tc.x, _tc.z) - .04, _tc.z);
    coping.rotation.y = Math.atan2(-_tt.x, -_tt.z);
    gapGroup.add(coping);

    for (let cs = lipS + 3.5; cs <= lipS + opt.gapLen - 3.5; cs += 4.2) {
      sampleTrailAt(tr, cs, _tc, _tt, _tr);
      _tc.addScaledVector(_tr, opt.sideOffset);
      for (const lat of [-3.0, 0, 3.0]) {
        const bx = _tc.x + _tr.x * lat, bz = _tc.z + _tr.z * lat;
        const b = new THREE.Mesh(rockSlabGeo, slabMat);
        b.position.set(bx, baseTrailHeight(bx, bz) + .15, bz);
        b.scale.set(1.8, .85, 1.6);
        b.rotation.y = bx * .3;
        gapGroup.add(b);
      }
    }
    group.add(gapGroup);
  }

  function addSharkFinVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const finGroup = new THREE.Group();
    finGroup.name = 'Shark-Fin Hip Kicker';
    const latCenter = opt.hardOnSide ? opt.sideOffset : -opt.bSide * 1.85;
    const leanRoll = opt.hardOnSide ? opt.bSide * .14 : -opt.bSide * .18;
    let stepIdx = 0;
    for (let d = -10.8; d <= 0; d += .82) {
      const s = opt.centerS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const kx = _tc.x + _tr.x * latCenter, kz = _tc.z + _tr.z * latCenter;
      const yPrev = baseTrailHeight(kx - _tt.x * .41, kz - _tt.z * .41);
      const yCur = baseTrailHeight(kx, kz);
      const fwdStep = Math.min(.41, Math.max(.02, opt.centerS - s));
      const yNext = baseTrailHeight(kx + _tt.x * fwdStep, kz + _tt.z * fwdStep);
      const entrySink = d < -9.2 ? ((-9.2 - d) / 1.6) * .16 : 0;
      const pitch = Math.atan2(yNext - yPrev, .41 + fwdStep);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(3.8, .20, .74), stepIdx === 0 ? featureGoldMat : bridgeWood);
      plank.position.set(kx, yCur - .04 - entrySink, kz);
      plank.rotation.set(pitch, yaw, leanRoll, 'YXZ');
      finGroup.add(plank);
      // High-contrast orange/dark side stringer rails so shark-fin silhouette pops cleanly
      for (const side of [-1.85, 1.85]) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(.22, .32, .86), d > -3.5 ? featureOrangeMat : bridgeRailMat);
        rail.position.set(kx + _tr.x * side, yCur + .02 - entrySink + Math.sin(leanRoll) * side, kz + _tr.z * side);
        rail.rotation.set(pitch, yaw, leanRoll, 'YXZ');
        finGroup.add(rail);
      }
      // Vertical under-deck support framing sunk cleanly into terrain
      if (d > -7.5 && stepIdx % 3 === 0) {
        const finH = Math.max(1.2, (d + 10.8) * .28 + 1.1);
        for (const side of [-1.55, 1.55]) {
          const pxPost = kx + _tr.x * side, pzPost = kz + _tr.z * side;
          const post = new THREE.Mesh(new THREE.BoxGeometry(.24, finH, .24), bridgeRailMat);
          post.position.set(pxPost, yCur - finH * .5 - .05, pzPost);
          finGroup.add(post);
        }
      }
      stepIdx++;
    }
    sampleTrailAt(tr, opt.centerS, _tc, _tt, _tr);
    const ax = _tc.x + _tr.x * latCenter, az = _tc.z + _tr.z * latCenter;
    const lipBar = new THREE.Mesh(new THREE.BoxGeometry(4.0, .28, .38), featureGoldMat);
    lipBar.position.set(ax, baseTrailHeight(ax, az) - .06, az);
    lipBar.rotation.set(0, Math.atan2(-_tt.x, -_tt.z), leanRoll, 'YXZ');
    finGroup.add(lipBar);
    group.add(finGroup);
  }

  function addStepUpVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const g = new THREE.Group();
    g.name = 'Step-Up Jump';
    const lipS = opt.centerS - 6.0;
    const landS = opt.centerS + 4.5;
    let stepIdx = 0;
    for (let d = -7.6; d <= 0; d += .80) {
      const s = lipS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const yPrev = baseTrailHeight(_tc.x - _tt.x * .40, _tc.z - _tt.z * .40);
      const yCur = baseTrailHeight(_tc.x, _tc.z);
      const fwdStep = Math.min(.40, Math.max(.02, lipS - s));
      const yNext = baseTrailHeight(_tc.x + _tt.x * fwdStep, _tc.z + _tt.z * fwdStep);
      const pitch = Math.atan2(yNext - yPrev, .40 + fwdStep);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(4.6, .18, .72), stepIdx === 0 ? featureGoldMat : bridgeWood);
      plank.position.set(_tc.x, yCur - .03, _tc.z);
      plank.rotation.set(pitch, yaw, 0, 'YXZ');
      g.add(plank);
      for (const side of [-2.22, 2.22]) {
        const kerb = new THREE.Mesh(new THREE.BoxGeometry(.22, .26, .80), d > -2.8 ? featureOrangeMat : bridgeRailMat);
        kerb.position.set(_tc.x + _tr.x * side, yCur + .03, _tc.z + _tr.z * side);
        kerb.rotation.set(pitch, yaw, 0, 'YXZ');
        g.add(kerb);
      }
      stepIdx++;
    }
    sampleTrailAt(tr, lipS, _tc, _tt, _tr);
    _tc.addScaledVector(_tr, opt.sideOffset);
    const lipBar = new THREE.Mesh(new THREE.BoxGeometry(4.8, .26, .34), featureGoldMat);
    lipBar.position.set(_tc.x, baseTrailHeight(_tc.x, _tc.z) - .05, _tc.z);
    lipBar.rotation.y = Math.atan2(-_tt.x, -_tt.z);
    g.add(lipBar);
    // Landing deck threshold bar + framing posts on elevated upper plateau
    sampleTrailAt(tr, landS, _tc, _tt, _tr);
    _tc.addScaledVector(_tr, opt.sideOffset);
    const yawL = Math.atan2(-_tt.x, -_tt.z);
    const landBar = new THREE.Mesh(new THREE.BoxGeometry(5.2, .22, .40), featureOrangeMat);
    landBar.position.set(_tc.x, baseTrailHeight(_tc.x, _tc.z) - .04, _tc.z);
    landBar.rotation.y = yawL;
    g.add(landBar);
    for (const side of [-2.5, 2.5]) {
      const px = _tc.x + _tr.x * side, pz = _tc.z + _tr.z * side;
      const stake = new THREE.Mesh(new THREE.BoxGeometry(.18, 1.35, .18), featureGoldMat);
      stake.position.set(px, baseTrailHeight(px, pz) + .62, pz);
      g.add(stake);
    }
    group.add(g);
  }

  function addStepDownVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const g = new THREE.Group();
    g.name = 'Step-Down Jump';
    const lipS = opt.centerS - 3.5;
    const landS = opt.centerS + 7.5;
    let stepIdx = 0;
    for (let d = -8.0; d <= 0; d += .82) {
      const s = lipS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const yCur = baseTrailHeight(_tc.x, _tc.z);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(4.8, .20, .74), d > -1.0 ? featureOrangeMat : bridgeWood);
      plank.position.set(_tc.x, yCur - .04, _tc.z);
      plank.rotation.y = yaw;
      g.add(plank);
      for (const side of [-2.32, 2.32]) {
        const kerb = new THREE.Mesh(new THREE.BoxGeometry(.22, .28, .82), bridgeRailMat);
        kerb.position.set(_tc.x + _tr.x * side, yCur + .04, _tc.z + _tr.z * side);
        kerb.rotation.y = yaw;
        g.add(kerb);
      }
      if (d > -4.0 && stepIdx % 2 === 0) {
        for (const side of [-2.05, 2.05]) {
          const px = _tc.x + _tr.x * side, pz = _tc.z + _tr.z * side;
          const post = new THREE.Mesh(new THREE.BoxGeometry(.26, 4.2, .26), bridgeRailMat);
          post.position.set(px, yCur - 2.05, pz);
          g.add(post);
        }
      }
      stepIdx++;
    }
    // High-visibility lower landing transition markers & flanking anchor boulders
    sampleTrailAt(tr, landS, _tc, _tt, _tr);
    _tc.addScaledVector(_tr, opt.sideOffset);
    for (const side of [-2.9, 2.9]) {
      const bx = _tc.x + _tr.x * side, bz = _tc.z + _tr.z * side;
      const b = new THREE.Mesh(rockSlabGeo, rockMat);
      b.position.set(bx, baseTrailHeight(bx, bz) + .25, bz);
      b.scale.set(1.15, .75, 1.35);
      b.rotation.y = bx * .4;
      g.add(b);
      const stake = new THREE.Mesh(new THREE.BoxGeometry(.18, 1.15, .18), proDoubleMat);
      stake.position.set(bx, baseTrailHeight(bx, bz) + 1.0, bz);
      g.add(stake);
    }
    group.add(g);
  }

  function addRockGardenVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const g = new THREE.Group();
    g.name = 'Armored Rock Garden';
    const seed = opt.centerS * 0.13 + opt.trailIdx * 7.3;
    for (let ds = -11.0; ds <= 11.0; ds += 2.2) {
      const s = opt.centerS + ds;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      for (let k = 0; k < 4; k++) {
        const h1 = Math.sin(seed + ds * 1.9 + k * 3.7);
        const h2 = Math.cos(seed + ds * 1.1 + k * 5.3);
        const lat = h1 * 2.55;
        const px = _tc.x + _tr.x * lat + _tt.x * h2 * 0.65;
        const pz = _tc.z + _tr.z * lat + _tt.z * h2 * 0.65;
        const r = new THREE.Mesh(rockSlabGeo, k % 2 === 0 ? slabMat : rockMat);
        const sx = 0.72 + Math.abs(h2) * 0.78;
        const sy = 0.24 + Math.abs(h1) * 0.20;
        const sz = 0.68 + Math.abs(Math.sin(ds + k)) * 0.72;
        r.position.set(px, baseTrailHeight(px, pz) - sy * 0.24, pz);
        r.scale.set(sx, sy, sz);
        r.rotation.set(h1 * 0.14, yaw + h2 * 1.4, h2 * 0.12, 'YXZ');
        g.add(r);
      }
      if (Math.abs(Math.round(ds / 2.2)) % 2 === 0) {
        for (const side of [-3.4, 3.4]) {
          const bx = _tc.x + _tr.x * side, bz = _tc.z + _tr.z * side;
          const bMinY = Math.min(baseTrailHeight(bx, bz), baseTrailHeight(bx + .9, bz), baseTrailHeight(bx - .9, bz), baseTrailHeight(bx, bz + .9), baseTrailHeight(bx, bz - .9));
          const borderRock = new THREE.Mesh(rockSlabGeo, rockMat);
          borderRock.position.set(bx, bMinY - .22, bz);
          borderRock.scale.set(1.25, .82, 1.35);
          borderRock.rotation.y = yaw + side * .5;
          g.add(borderRock);
        }
      }
    }
    group.add(g);
  }

  function addRockSlabVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const g = new THREE.Group();
    g.name = 'Steep Rock Slab Roller';
    for (let d = -9.5; d <= 12.5; d += 2.2) {
      const s = opt.centerS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const yPrev = baseTrailHeight(_tc.x - _tt.x * 1.1, _tc.z - _tt.z * 1.1);
      const yCur = baseTrailHeight(_tc.x, _tc.z);
      const yNext = baseTrailHeight(_tc.x + _tt.x * 1.1, _tc.z + _tt.z * 1.1);
      const pitch = Math.atan2(yNext - yPrev, 2.2);
      // Wide continuous granite bedrock plates forming a smooth steep whaleback roller
      for (const lat of [-1.8, 0, 1.8]) {
        const px = _tc.x + _tr.x * lat, pz = _tc.z + _tr.z * lat;
        const plate = new THREE.Mesh(new THREE.BoxGeometry(2.65, .72, 2.75), lat === 0 ? slabMat : rockMat);
        plate.position.set(px, baseTrailHeight(px, pz) - .24, pz);
        plate.rotation.set(pitch, yaw + lat * .06, -lat * .05, 'YXZ');
        g.add(plate);
      }
      // Large flanking granite cheek boulders framing the slab line
      if (Math.abs(Math.round(d / 2.2)) % 2 === 0) {
        for (const side of [-3.55, 3.55]) {
          const bx = _tc.x + _tr.x * side, bz = _tc.z + _tr.z * side;
          const bMinY = Math.min(baseTrailHeight(bx, bz), baseTrailHeight(bx + 1.1, bz), baseTrailHeight(bx - 1.1, bz), baseTrailHeight(bx, bz + 1.1), baseTrailHeight(bx, bz - 1.1));
          const cheek = new THREE.Mesh(rockSlabGeo, rockMat);
          cheek.position.set(bx, bMinY - .28, bz);
          cheek.scale.set(1.55, 1.15, 1.85);
          cheek.rotation.set(.12, yaw + side * .4, side * -.18, 'YXZ');
          g.add(cheek);
        }
      }
    }
    group.add(g);
  }

  function addDirtChuteVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const g = new THREE.Group();
    g.name = 'Steep Dirt Chute with Catch Berm';
    // Entry warning stakes at the drop-in crest
    sampleTrailAt(tr, opt.centerS - 12.0, _tc, _tt, _tr);
    _tc.addScaledVector(_tr, opt.sideOffset);
    const yawEntry = Math.atan2(-_tt.x, -_tt.z);
    for (const side of [-2.85, 2.85]) {
      const sx = _tc.x + _tr.x * side, sz = _tc.z + _tr.z * side;
      const post = new THREE.Mesh(new THREE.BoxGeometry(.22, 1.75, .22), featureOrangeMat);
      post.position.set(sx, baseTrailHeight(sx, sz) + .80, sz);
      post.rotation.y = yawEntry;
      g.add(post);
    }
    // Timber retaining crib logs shoring up both steep chute walls
    for (let d = -9.0; d <= 5.5; d += 2.8) {
      const s = opt.centerS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      for (const side of [-2.65, 2.65]) {
        const lx = _tc.x + _tr.x * side, lz = _tc.z + _tr.z * side;
        const yWall = baseTrailHeight(lx, lz);
        const log = new THREE.Mesh(new THREE.CylinderGeometry(.24, .26, 3.0, 7), cedarLogMat);
        log.position.set(lx, yWall + .12, lz);
        log.rotation.set(Math.PI * .5 + Math.atan(_tt.y) * .6, yaw, 0, 'YXZ');
        g.add(log);
        const stake = new THREE.Mesh(new THREE.BoxGeometry(.18, 1.15, .18), bridgeRailMat);
        stake.position.set(lx, yWall + .22, lz);
        g.add(stake);
      }
    }
    // Catch-berm crest lip markers sweeping around the exit bank
    for (let d = 6.5; d <= 14.5; d += 2.2) {
      const s = opt.centerS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const sx = _tc.x + _tr.x * opt.bSide * 3.2, sz = _tc.z + _tr.z * opt.bSide * 3.2;
      const bermStake = new THREE.Mesh(new THREE.BoxGeometry(.18, 1.25, .18), featureGoldMat);
      bermStake.position.set(sx, baseTrailHeight(sx, sz) + .55, sz);
      g.add(bermStake);
    }
    group.add(g);
  }

  function addOffCamberVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const g = new THREE.Group();
    g.name = 'Off-Camber Traverse';
    const lowSide = opt.bSide;
    for (let d = -12.0; d <= 12.0; d += 3.0) {
      const s = opt.centerS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      _tc.addScaledVector(_tr, opt.sideOffset * bell);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      // Exposed diagonal pine roots sweeping across the tilted shelf
      const rootLog = new THREE.Mesh(new THREE.CylinderGeometry(.14, .18, 4.4, 6), rootMat);
      const ry = baseTrailHeight(_tc.x, _tc.z);
      const tiltAngle = lowSide * -0.26;
      rootLog.position.set(_tc.x, ry + .04, _tc.z);
      rootLog.rotation.set(tiltAngle * 0.25, yaw + lowSide * .42, Math.PI * .5 + tiltAngle, 'YXZ');
      g.add(rootLog);
      // Retaining edge log + marker stake along the low downhill valley edge
      const ex = _tc.x + _tr.x * lowSide * 2.85, ez = _tc.z + _tr.z * lowSide * 2.85;
      const ey = baseTrailHeight(ex, ez);
      const crib = new THREE.Mesh(new THREE.CylinderGeometry(.22, .24, 3.2, 7), cedarLogMat);
      crib.position.set(ex, ey - .04, ez);
      crib.rotation.set(Math.PI * .5, yaw, 0, 'YXZ');
      g.add(crib);
      if (Math.abs(Math.round(d / 3.0)) % 2 === 0) {
        const stake = new THREE.Mesh(new THREE.BoxGeometry(.16, 1.05, .16), featureGoldMat);
        stake.position.set(ex, ey + .42, ez);
        g.add(stake);
      }
    }
    group.add(g);
  }

  function addAFrameBridgeVisual(opt: OptionalFeature) {
    const tr = opt.trail;
    const g = new THREE.Group();
    g.name = 'Wooden A-Frame Bridge';
    const step = .85;
    let idxCount = 0;
    for (let ds = -11.4; ds <= 11.4; ds += step) {
      const s = opt.centerS + ds;
      const f = THREE.MathUtils.clamp(s / tr.ds, 0, tr.count - 1);
      const i0 = Math.floor(f), u = f - i0;
      const c = tr.centers[i0].clone().lerp(tr.centers[i0 + 1], u);
      const t = tr.tangents[i0].clone().lerp(tr.tangents[i0 + 1], u).normalize();
      const r = tr.rights[i0].clone().lerp(tr.rights[i0 + 1], u).normalize();
      const bell = opt.hardOnSide ? bLineBell(s, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      c.addScaledVector(r, opt.sideOffset * bell);
      const yaw = Math.atan2(-t.x, -t.z);
      const deckY = Math.max(c.y, baseTrailHeight(c.x, c.z)) + aFrameProfile(s, opt.centerS, opt.height);
      const sNext = Math.min(tr.length, s + step);
      const fN = THREE.MathUtils.clamp(sNext / tr.ds, 0, tr.count - 1);
      const iN = Math.floor(fN), uN = fN - iN;
      const cN = tr.centers[iN].clone().lerp(tr.centers[iN + 1], uN);
      const rN = tr.rights[iN].clone().lerp(tr.rights[iN + 1], uN).normalize();
      const bellN = opt.hardOnSide ? bLineBell(sNext, opt.centerS, opt.coreHalf, opt.halfSpan) : 1;
      cN.addScaledVector(rN, opt.sideOffset * bellN);
      const deckYNext = Math.max(cN.y, baseTrailHeight(cN.x, cN.z)) + aFrameProfile(sNext, opt.centerS, opt.height);
      const pitch = Math.atan2(deckYNext - deckY, step);

      const isEnd = Math.abs(ds) > 10.2;
      const plank = new THREE.Mesh(new THREE.BoxGeometry(3.65, .20, step * 1.06), isEnd ? featureGoldMat : bridgeWood);
      plank.position.set(c.x, deckY - .01, c.z);
      plank.rotation.set(pitch, yaw, 0, 'YXZ');
      g.add(plank);

      // Sloped side stringers & raised truss handrails framing the iconic A-frame silhouette
      for (const side of [-1.72, 1.72]) {
        const kerb = new THREE.Mesh(new THREE.BoxGeometry(.22, .22, step * 1.06), bridgeRailMat);
        kerb.position.set(c.x + r.x * side, deckY + .12, c.z + r.z * side);
        kerb.rotation.set(pitch, yaw, 0, 'YXZ');
        g.add(kerb);
        const topRail = new THREE.Mesh(new THREE.BoxGeometry(.16, .16, step * 1.06), bridgeRailMat);
        topRail.position.set(c.x + r.x * side, deckY + 1.08, c.z + r.z * side);
        topRail.rotation.set(pitch, yaw, 0, 'YXZ');
        g.add(topRail);
      }

      // Vertical truss posts & under-deck bents with X-bracing at center & mid-ramps
      if (idxCount % 3 === 0) {
        const groundY = Math.min(
          baseTrailHeight(c.x, c.z),
          baseTrailHeight(c.x + r.x * 1.7, c.z + r.z * 1.7),
          baseTrailHeight(c.x - r.x * 1.7, c.z - r.z * 1.7),
        );
        const dropH = Math.max(2.0, deckY - groundY + 1.7);
        for (const side of [-1.70, 1.70]) {
          const px = c.x + r.x * side, pz = c.z + r.z * side;
          const railPost = new THREE.Mesh(new THREE.BoxGeometry(.18, 1.15, .18), bridgeRailMat);
          railPost.position.set(px, deckY + .58, pz);
          g.add(railPost);
          const leg = new THREE.Mesh(new THREE.BoxGeometry(.26, dropH, .26), bridgeRailMat);
          leg.position.set(px, deckY - dropH * .5 - .08, pz);
          g.add(leg);
        }
        if (Math.abs(ds) < 6.0) {
          for (const ang of [.46, -.46]) {
            const brace = new THREE.Mesh(new THREE.BoxGeometry(3.5, .18, .18), bridgeRailMat);
            brace.position.set(c.x, deckY - Math.min(1.6, dropH * .45), c.z);
            brace.rotation.set(0, yaw, ang, 'YXZ');
            g.add(brace);
          }
        }
      }
      idxCount++;
    }
    group.add(g);
  }

  for (const opt of optionalFeatures) {
    addSplitSign(opt);
    if (opt.kind === 'drop') {
      addWoodenDrop(opt);
    } else if (opt.kind === 'skinny') {
      const idx = Math.floor(opt.trail.count * opt.frac);
      const c = opt.trail.centers[idx].clone().addScaledVector(opt.trail.rights[idx], opt.sideOffset);
      addLadderBridge(c, opt.trail.tangents[idx], 1.50, 6, 1.25, .02);
    } else if (opt.kind === 'logride') {
      addLogRide(opt);
    } else if (opt.kind === 'skybridge') {
      addSkyBridge(opt);
    } else if (opt.kind === 'rocksteps') {
      addRockSteps(opt);
    } else if (opt.kind === 'gap') {
      addCanyonGapVisual(opt);
    } else if (opt.kind === 'sharkfin') {
      addSharkFinVisual(opt);
    } else if (opt.kind === 'stepup') {
      addStepUpVisual(opt);
    } else if (opt.kind === 'stepdown') {
      addStepDownVisual(opt);
    } else if (opt.kind === 'rockgarden') {
      addRockGardenVisual(opt);
    } else if (opt.kind === 'rockslab') {
      addRockSlabVisual(opt);
    } else if (opt.kind === 'chute') {
      addDirtChuteVisual(opt);
    } else if (opt.kind === 'offcamber') {
      addOffCamberVisual(opt);
    } else if (opt.kind === 'aframe') {
      addAFrameBridgeVisual(opt);
    }
  }

  // (whaleTailSpecs hoisted above the 2D OBB layout pass)
  function addWhaleTailKicker(tr: BuiltTrail, lipFrac: number, rampLen: number) {
    const lipS = lipFrac * tr.length;
    const kicker = new THREE.Group();
    kicker.name = 'Timber whale-tail booter';
    let stepIdx = 0;
    for (let d = 0.2; d <= rampLen; d += .80) {
      const s = lipS - rampLen + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const yPrev = baseTrailHeight(_tc.x - _tt.x * .40, _tc.z - _tt.z * .40);
      const yCur = baseTrailHeight(_tc.x, _tc.z);
      const fwdStep = Math.min(.40, Math.max(.02, lipS - s));
      const yNext = baseTrailHeight(_tc.x + _tt.x * fwdStep, _tc.z + _tt.z * fwdStep);
      const entrySink = d < 1.8 ? ((1.8 - d) / 1.6) * .16 : 0;
      const pitch = Math.atan2(yNext - yPrev, .40 + fwdStep);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(4.8, .20, .74), stepIdx === 0 ? featureGoldMat : bridgeWood);
      plank.position.set(_tc.x, yCur + .18 - entrySink, _tc.z);
      plank.rotation.set(pitch, yaw, 0, 'YXZ');
      kicker.add(plank);
      for (const side of [-2.32, 2.32]) {
        const kerb = new THREE.Mesh(new THREE.BoxGeometry(.22, .30, .86), d > rampLen - 3.6 ? featureOrangeMat : bridgeRailMat);
        kerb.position.set(_tc.x + _tr.x * side, yCur + .22 - entrySink, _tc.z + _tr.z * side);
        kerb.rotation.set(pitch, yaw, 0, 'YXZ');
        kicker.add(kerb);
      }
      if (d > rampLen * .32 && stepIdx % 3 === 0) {
        for (const side of [-1.9, 1.9]) {
          const pxPost = _tc.x + _tr.x * side, pzPost = _tc.z + _tr.z * side;
          const topY = Math.min(yCur, baseTrailHeight(pxPost, pzPost)) - .14;
          const post = new THREE.Mesh(new THREE.BoxGeometry(.26, 3.8, .26), bridgeRailMat);
          post.position.set(pxPost, topY - 1.9, pzPost);
          kicker.add(post);
        }
      }
      stepIdx++;
    }
    sampleTrailAt(tr, lipS, _tc, _tt, _tr);
    const lipCoping = new THREE.Mesh(new THREE.BoxGeometry(5.0, .28, .38), featureGoldMat);
    lipCoping.position.set(_tc.x, baseTrailHeight(_tc.x, _tc.z) + .22, _tc.z);
    lipCoping.rotation.y = Math.atan2(-_tt.x, -_tt.z);
    kicker.add(lipCoping);
    group.add(kicker);
  }
  for (const wt of whaleTailSpecs) {
    addWhaleTailKicker(wt.tr, wt.lipFrac, wt.rampLen);
  }

  // Timber A-Frame Bridge along trail
  function addTrailAFrame(tr: BuiltTrail, frac: number, halfSpan: number) {
    const centerS = frac * tr.length;
    const af = new THREE.Group();
    af.name = 'Trail timber A-frame';
    let stepIdx = 0;
    for (let d = -halfSpan; d <= halfSpan; d += .80) {
      const s = centerS + d;
      sampleTrailAt(tr, s, _tc, _tt, _tr);
      const yaw = Math.atan2(-_tt.x, -_tt.z);
      const yPrev = baseTrailHeight(_tc.x - _tt.x * .40, _tc.z - _tt.z * .40);
      const yCur = baseTrailHeight(_tc.x, _tc.z);
      const yNext = baseTrailHeight(_tc.x + _tt.x * .40, _tc.z + _tt.z * .40);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(3.2, .16, .70), bridgeWood);
      plank.position.set(_tc.x, yCur + .20, _tc.z);
      plank.rotation.set(Math.atan2(yNext - yPrev, .80), yaw, 0, 'YXZ');
      af.add(plank);
      if (Math.abs(d) < 2.4 && stepIdx % 2 === 0) {
        for (const side of [-1.25, 1.25]) {
          const pxPost = _tc.x + _tr.x * side, pzPost = _tc.z + _tr.z * side;
          const topY = Math.min(yCur, baseTrailHeight(pxPost, pzPost)) - .14;
          const post = new THREE.Mesh(new THREE.BoxGeometry(.2, 2.5, .2), bridgeRailMat);
          post.position.set(pxPost, topY - 1.25, pzPost);
          af.add(post);
        }
      }
      stepIdx++;
    }
    group.add(af);
  }
  for (const af of trailAFrameSpecs) addTrailAFrame(af.tr, af.frac, af.halfSpan);

  // Blueprint #6: Dynamic Teeter-Totters (5 live tilting beams across trails & Skills Park)
  const hingeMat = materialFactory(0xe4a84c, 'metal');
  const bumperMat = materialFactory(0x172f37, 'rubber');
  function buildSeesawMesh(ss: DynamicSeesaw, parent: THREE.Group, name: string) {
    const pivot = new THREE.Group();
    pivot.position.set(ss.origin.x, ss.fulcrumY, ss.origin.z);
    pivot.rotation.y = ss.yaw;
    pivot.name = name;
    const fulcrumBlock = new THREE.Mesh(new THREE.BoxGeometry(2.1, 1.85, 1.05), rockMat);
    fulcrumBlock.position.set(0, -.92, 0);
    pivot.add(fulcrumBlock);
    const hingePin = new THREE.Mesh(new THREE.CylinderGeometry(.11, .11, ss.halfWidth * 2.3, 8), hingeMat);
    hingePin.rotation.z = Math.PI / 2;
    pivot.add(hingePin);
    for (const endZ of [-(ss.halfLen - .9), ss.halfLen - .9]) {
      const bumper = new THREE.Mesh(new THREE.BoxGeometry(1.55, .34, .48), bumperMat);
      bumper.position.set(0, -1.22, endZ);
      pivot.add(bumper);
    }
    const beam = new THREE.Group();
    for (let z = -ss.halfLen; z <= ss.halfLen; z += .84) {
      const slat = new THREE.Mesh(new THREE.BoxGeometry(ss.halfWidth * 1.9, .18, .70), bridgeWood);
      slat.position.set(0, .06, z);
      beam.add(slat);
    }
    for (const side of [-1, 1]) {
      const stringer = new THREE.Mesh(new THREE.BoxGeometry(.21, .31, ss.halfLen * 2), bridgeRailMat);
      stringer.position.set(side * (ss.halfWidth - .14), -.12, 0);
      beam.add(stringer);
    }
    const counterweight = new THREE.Mesh(new THREE.BoxGeometry(1.28, .35, .58), rockMat);
    counterweight.position.set(0, -.31, ss.halfLen - .58);
    beam.add(counterweight);
    beam.rotation.x = ss.basePitch + ss.angle;
    pivot.add(beam);
    parent.add(pivot);
    ss.beam = beam;
  }
  for (let si = 0; si < seesaws.length - 1; si++) {
    buildSeesawMesh(seesaws[si], group, `Dynamic teeter-totter ${si + 1}`);
  }

  // Blueprint #8: Armored Rock Gardens (visual foundation keystones & cobbles embedded in the dirt)
  const rockGeo = new THREE.IcosahedronGeometry(1, 0);
  const cobbleItems: Array<{ position: THREE.Vector3; scale: THREE.Vector3; angle: number }> = [];
  for (const rg of rockGardenCenters) {
    const tr = rg.trail;
    const centerS = rg.frac * tr.length;
    for (let i = 0; i < 65; i++) {
      const s = centerS + (random() - .5) * rg.len;
      const lat = (random() - .5) * (tr.width * .82);
      const idx = THREE.MathUtils.clamp(Math.floor(s / tr.ds), 0, tr.count);
      const px = tr.centers[idx].x + tr.rights[idx].x * lat;
      const pz = tr.centers[idx].z + tr.rights[idx].z * lat;
      const size = .36 + random() * .55;
      cobbleItems.push({
        position: new THREE.Vector3(px, baseTrailHeight(px, pz) - .08, pz),
        scale: new THREE.Vector3(size * 1.35, size * .30, size * 1.1),
        angle: random() * 6.28,
      });
    }
  }
  // Skills Park Zone E1: Technical Rock Skills Pit cobbles (x=326, z=-1556..-1580)
  for (let i = 0; i < 42; i++) {
    const px = 326 + (random() - .5) * 7.6;
    const pz = -1557 - random() * 22;
    const size = .34 + random() * .48;
    cobbleItems.push({
      position: new THREE.Vector3(px, baseTrailHeight(px, pz) - .07, pz),
      scale: new THREE.Vector3(size * 1.35, size * .30, size * 1.1),
      angle: random() * 6.28,
    });
  }
  // Blueprint #9: Rock Slabs & Rolls (large anchored bedrock plates across trails)
  for (const [tr, frac] of [
    [mainBaseTrail, .135], [westTrail, .21], [eastTrail, .195], [alpineTrail, .64], [sunriseTrail, .55],
    [glacierWestTrail, .12], [glacierEastTrail, .11], [eastBluffTrail, .27],
    [northRidgeTrail, .24], [nwGlacierTrail, .14], [eastChuteTrail, .18], [innerEastTrail, .55],
  ] as const) {
    const idx = Math.floor(tr.count * frac);
    const c = tr.centers[idx], t = tr.tangents[idx], r = tr.rights[idx];
    const yaw = Math.atan2(-t.x, -t.z);
    for (let k = -4; k <= 4; k++) {
      const px = c.x + t.x * k * 2.1 + r.x * (k % 2 ? .8 : -.8);
      const pz = c.z + t.z * k * 2.1 + r.z * (k % 2 ? .8 : -.8);
      const slab = new THREE.Mesh(new THREE.BoxGeometry(4.8, 1.1, 3.6), slabMat);
      slab.position.set(px, baseTrailHeight(px, pz) - .42, pz);
      slab.rotation.set(Math.atan(t.y) * .8, yaw + (k % 2 ? .12 : -.12), (k % 2 ? .06 : -.06), 'YXZ');
      group.add(slab);
    }
  }

  // ==================== KOMOREBI SKILLS PARK 3D FEATURES ====================
  const parkGroup = new THREE.Group();
  parkGroup.name = 'Komorebi Skills Park';

  // Helper: draped dirt rectangle mesh
  function buildDirtRect(xMin: number, xMax: number, zMin: number, zMax: number, xSteps: number, zSteps: number, mat: THREE.Material, yOffset: number) {
    const verts: number[] = [], idx: number[] = [];
    const stride = xSteps + 1;
    for (let iz = 0; iz <= zSteps; iz++) {
      const wz = THREE.MathUtils.lerp(zMax, zMin, iz / zSteps);
      for (let ix = 0; ix <= xSteps; ix++) {
        const wx = THREE.MathUtils.lerp(xMin, xMax, ix / xSteps);
        verts.push(wx, baseTrailHeight(wx, wz) + yOffset, wz);
      }
    }
    for (let iz = 0; iz < zSteps; iz++) {
      for (let ix = 0; ix < xSteps; ix++) {
        const a = iz * stride + ix, b = a + stride;
        idx.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    parkGroup.add(new THREE.Mesh(geo, mat));
  }

  // Zone A: Closed Oval Pump Track black asphalt loop (around PUMP_X=292, PUMP_Z=-1500)
  {
    const loopPts: Array<{ cx: number; cz: number; nx: number; nz: number }> = [];
    const turnSteps = 44, strSteps = 28;
    for (let i = 0; i < turnSteps; i++) {
      const a = (i / turnSteps) * Math.PI;
      const ca = Math.cos(a), sa = Math.sin(a);
      loopPts.push({ cx: PUMP_X + ca * PUMP_R, cz: PUMP_Z + PUMP_HALF_S + sa * PUMP_R, nx: ca, nz: sa });
    }
    for (let i = 0; i < strSteps; i++) {
      const z = THREE.MathUtils.lerp(PUMP_Z + PUMP_HALF_S, PUMP_Z - PUMP_HALF_S, i / strSteps);
      loopPts.push({ cx: PUMP_X - PUMP_R, cz: z, nx: -1, nz: 0 });
    }
    for (let i = 0; i < turnSteps; i++) {
      const a = Math.PI + (i / turnSteps) * Math.PI;
      const ca = Math.cos(a), sa = Math.sin(a);
      loopPts.push({ cx: PUMP_X + ca * PUMP_R, cz: PUMP_Z - PUMP_HALF_S + sa * PUMP_R, nx: ca, nz: sa });
    }
    for (let i = 0; i < strSteps; i++) {
      const z = THREE.MathUtils.lerp(PUMP_Z - PUMP_HALF_S, PUMP_Z + PUMP_HALF_S, i / strSteps);
      loopPts.push({ cx: PUMP_X + PUMP_R, cz: z, nx: 1, nz: 0 });
    }
    function buildPumpBand(latStart: number, latEnd: number, steps: number, mat: THREE.Material, yStart: number, yEnd: number) {
      const stride = steps + 1;
      const verts: number[] = [], idx: number[] = [];
      const n = loopPts.length;
      for (let i = 0; i < n; i++) {
        const pt = loopPts[i];
        for (let j = 0; j <= steps; j++) {
          const u = j / steps;
          const lat = THREE.MathUtils.lerp(latStart, latEnd, u);
          const wx = pt.cx + pt.nx * lat, wz = pt.cz + pt.nz * lat;
          verts.push(wx, baseTrailHeight(wx, wz) + THREE.MathUtils.lerp(yStart, yEnd, u), wz);
        }
      }
      for (let i = 0; i < n; i++) {
        const iNext = (i + 1) % n;
        for (let j = 0; j < steps; j++) {
          const a = i * stride + j, b = iNext * stride + j;
          idx.push(a, b, a + 1, a + 1, b, b + 1);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      parkGroup.add(new THREE.Mesh(geo, mat));
    }
    buildPumpBand(-6.0, -2.15, 3, dirt, .03, .08);
    buildPumpBand(2.15, 6.0, 3, dirt, .08, .03);
    buildPumpBand(-2.2, 2.2, 5, asphaltMat, .09, .09);
    buildPumpBand(-.85, .85, 2, asphaltCenter, .105, .105);
  }

  // Zone B: 3-Tier Progressive Wooden Drops + Wide Dirt Transition Landing Mound
  buildDirtRect(346, 370, -1496, -1447, 14, 24, edge, .03);
  buildDirtRect(347.5, 368.5, -1495, -1448, 12, 22, dirt, .08);
  buildDirtRect(349, 367, -1493, DROP_LIP_Z, 10, 14, worn, .10);
  for (const lane of DROP_LANES) {
    const deckY = parkBenchY(DROP_LIP_Z) + lane.h;
    const laneMat = flatMaterial(lane.color);
    // Flat launch wooden planks (-1463 -> -1472) + approach sloped ramp planks (-1449 -> -1463)
    for (let z = -1463; z >= DROP_LIP_Z; z -= .82) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(4.4, .18, .70), bridgeWood);
      plank.position.set(lane.x, baseTrailHeight(lane.x, z) + .04, z);
      parkGroup.add(plank);
    }
    for (let z = -1449.5; z > -1463; z -= 1.05) {
      const y = baseTrailHeight(lane.x, z);
      const nextY = baseTrailHeight(lane.x, z - 1.05);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(4.2, .16, .92), bridgeWood);
      plank.position.set(lane.x, y + .04, z);
      plank.rotation.x = Math.atan2(nextY - y, 1.05);
      parkGroup.add(plank);
    }
    // Painted launch edge beam + vertical support posts + diagonal knee braces
    const lipTrim = new THREE.Mesh(new THREE.BoxGeometry(4.55, .24, .32), laneMat);
    lipTrim.position.set(lane.x, deckY + .03, DROP_LIP_Z + .1);
    parkGroup.add(lipTrim);
    const postH = Math.max(1.4, lane.h + 1.1);
    for (const sx of [-1.85, 1.85]) {
      const stringer = new THREE.Mesh(new THREE.BoxGeometry(.22, .26, 9.2), bridgeRailMat);
      stringer.position.set(lane.x + sx, deckY - .15, -1467.5);
      parkGroup.add(stringer);
      for (const sz of [-1465, DROP_LIP_Z + .35]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(.24, postH, .24), bridgeRailMat);
        post.position.set(lane.x + sx, deckY - postH * .5, sz);
        parkGroup.add(post);
      }
      const brace = new THREE.Mesh(new THREE.BoxGeometry(.16, postH * .85, .16), bridgeRailMat);
      brace.position.set(lane.x + sx, deckY - postH * .45, DROP_LIP_Z + 1.2);
      brace.rotation.x = .62;
      parkGroup.add(brace);
    }
    // Flush painted threshold entry strip on each drop lane (no poles inside the dirt approach)
    const entryStrip = new THREE.Mesh(new THREE.BoxGeometry(4.2, .08, .42), laneMat);
    entryStrip.position.set(lane.x, baseTrailHeight(lane.x, -1449.5) + .04, -1449.5);
    parkGroup.add(entryStrip);
  }
  // Outer flank difficulty signposts strictly outside the 346..370 drop dirt apron
  for (const [sx, col] of [[344.2, DROP_LANES[0].color], [371.8, DROP_LANES[2].color]] as const) {
    const postY = parkBenchY(-1450);
    const signPost = new THREE.Mesh(new THREE.CylinderGeometry(.08, .1, 2.4, 5), bridgeRailMat);
    signPost.position.set(sx, postY + 1.2, -1450);
    parkGroup.add(signPost);
    const badge = new THREE.Mesh(new THREE.BoxGeometry(.7, .45, .1), flatMaterial(col));
    badge.position.set(sx, postY + 2.15, -1450);
    parkGroup.add(badge);
  }

  // Zone C1: Timber A-Frame Ramp (x=377, z=-1514..-1534)
  {
    for (let z = -1514.5; z >= -1533.5; z -= .82) {
      const y = baseTrailHeight(377, z);
      const yNext = baseTrailHeight(377, z - .82);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(3.2, .16, .70), bridgeWood);
      plank.position.set(377, y + .05, z);
      plank.rotation.x = Math.atan2(yNext - y, .82);
      parkGroup.add(plank);
    }
    for (const sz of [-1522, -1526]) {
      const py = baseTrailHeight(377, sz);
      for (const sx of [-1.25, 1.25]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(.20, 2.4, .20), bridgeRailMat);
        post.position.set(377 + sx, py - 1.1, sz);
        parkGroup.add(post);
      }
    }
  }

  // Zone C2: Elevated Cedar Skinny (x=377, z=-1542..-1562)
  {
    for (let z = -1542.5; z >= -1561.5; z -= .80) {
      const y = baseTrailHeight(377, z);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(1.55, .15, .66), bridgeWood);
      plank.position.set(377, y + .05, z);
      parkGroup.add(plank);
    }
    for (let z = -1545; z >= -1559; z -= 3.5) {
      const y = baseTrailHeight(377, z);
      for (const sx of [-.55, .55]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(.16, 1.2, .16), bridgeRailMat);
        post.position.set(377 + sx, y - .55, z);
        parkGroup.add(post);
      }
      const xBrace = new THREE.Mesh(new THREE.BoxGeometry(1.25, .10, .10), bridgeRailMat);
      xBrace.position.set(377, y - .45, z);
      xBrace.rotation.z = .42;
      parkGroup.add(xBrace);
    }
  }

  // Zone C3: Skills Park Dynamic Teeter-Totter (x=377, z=-1576)
  buildSeesawMesh(seesaws[seesaws.length - 1], parkGroup, 'Skills Park teeter-totter');

  // Zone D: 3-Pack Progression Jump Line dirt & worn surfaces + takeoff flags (x=256, z=-1534..-1612)
  buildDirtRect(251.5, 260.5, -1612, -1534, 6, 46, edge, .03);
  buildDirtRect(252.8, 259.2, -1612, -1534, 5, 46, dirt, .08);
  buildDirtRect(254.8, 257.2, -1612, -1534, 2, 46, worn, .105);
  for (const [fz, fcol] of [[-1543, 0x589b6e], [-1564, 0x4b87a8], [-1587, 0xe97843]] as const) {
    for (const side of [-1, 1]) {
      const fx = 256 + side * 5.6;
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(.08, .12, 2.8, 5), bridgeRailMat);
      pole.position.set(fx, baseTrailHeight(fx, fz) + 1.4, fz);
      parkGroup.add(pole);
      const flag = new THREE.Mesh(new THREE.PlaneGeometry(1.5, .65), flatMaterial(fcol));
      flag.position.set(fx - side * .6, baseTrailHeight(fx, fz) + 2.45, fz);
      parkGroup.add(flag);
    }
  }

  // Zone E1: Technical Rock Pit gravel bed (x=326, z=-1556..-1580)
  buildDirtRect(320.5, 331.5, -1580, -1556, 6, 14, rockMat, .02);

  // Zone E2: Steep Curved Timber Wallride (~52° face x=391.2..394.8, seamless 4-corner flush-fitted slats + hidden rear posts)
  buildDirtRect(386, 391.6, -1578, -1522, 4, 24, dirt, .07);
  for (let z = -1524; z >= -1576; z -= 1.10) {
    const zF = z + .58, zB = z - .58;
    const yAF = baseTrailHeight(391.2, zF) + .08;
    const yBF = baseTrailHeight(394.8, zF) + .08;
    const yCB = baseTrailHeight(394.8, zB) + .08;
    const yDB = baseTrailHeight(391.2, zB) + .08;
    const slat = buildFittedWallSlat(391.2, zF, yAF, 394.8, zF, yBF, 394.8, zB, yCB, 391.2, zB, yDB, .20, bridgeWood);
    parkGroup.add(slat);
    const yLo = baseTrailHeight(391.2, z);
    const yHi = baseTrailHeight(394.8, z);
    const dy = yHi - yLo;
    if (Math.abs(Math.round(z)) % 4 === 0 && dy > .35) {
      const bench = parkBenchY(z);
      const postTop = yHi - .28;
      const postBot = bench - 1.2;
      const postH = Math.max(1.4, postTop - postBot);
      const post = new THREE.Mesh(new THREE.BoxGeometry(.22, postH, .22), bridgeRailMat);
      post.position.set(395.05, (postTop + postBot) * .5, z);
      parkGroup.add(post);
      if (dy > 1.0) {
        const brace = new THREE.Mesh(new THREE.BoxGeometry(.16, Math.max(1.4, postTop - bench), .16), bridgeRailMat);
        brace.position.set(395.75, (postTop + bench) * .5 - .2, z);
        brace.rotation.z = -.46;
        parkGroup.add(brace);
        pendingPropColliders.push({ x: 395.55, z, radius: .55, kind: 'rock' });
      }
    }
  }

  group.add(parkGroup);

  // ==================== KOMOREBI BASE CAMP 3D PARK & PROPS ====================
  const baseCampGroup = new THREE.Group();
  baseCampGroup.name = 'Komorebi Base Camp';

  function buildBaseDirtRect(xMin: number, xMax: number, zMin: number, zMax: number, xSteps: number, zSteps: number, mat: THREE.Material, yOffset: number) {
    const verts: number[] = [], idx: number[] = [];
    const stride = xSteps + 1;
    for (let iz = 0; iz <= zSteps; iz++) {
      const wz = THREE.MathUtils.lerp(zMax, zMin, iz / zSteps);
      for (let ix = 0; ix <= xSteps; ix++) {
        const wx = THREE.MathUtils.lerp(xMin, xMax, ix / xSteps);
        verts.push(wx, baseTrailHeight(wx, wz) + yOffset, wz);
      }
    }
    for (let iz = 0; iz < zSteps; iz++) {
      for (let ix = 0; ix < xSteps; ix++) {
        const a = iz * stride + ix, b = a + stride;
        idx.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    baseCampGroup.add(new THREE.Mesh(geo, mat));
  }

  // Sculpted 1m-aligned tan dirt arena & north entry plaza (zero clipmap bleed-through)
  buildBaseDirtRect(-46, 46, -2006, -1824, 92, 182, dirt, .062);
  buildBaseDirtRect(-16, 16, -1826, -1800, 32, 26, dirt, .058);
  // Worn racing strips down the 3 parallel dirt jump lines
  buildBaseDirtRect(-23.8, -20.2, -1984, -1846, 3, 138, worn, .082);
  buildBaseDirtRect(.2, 3.8, -1984, -1846, 3, 138, worn, .082);
  buildBaseDirtRect(24.3, 27.7, -1984, -1846, 3, 138, worn, .082);
  // South horseshoe dirt return bowl worn groove
  buildBaseDirtRect(-26, 28, -2000, -1986, 32, 14, worn, .078);

  // Line 3 Timber Trick Kicker planks (x=26, z=-1959..-1969)
  for (let z = -1959.5; z >= -1968.8; z -= .92) {
    const y = baseTrailHeight(26, z);
    const yPrev = baseTrailHeight(26, z + .46);
    const yNext = baseTrailHeight(26, z - .46);
    const plank = new THREE.Mesh(new THREE.BoxGeometry(4.2, .18, .78), bridgeWood);
    plank.position.set(26, y + .11, z);
    plank.rotation.x = Math.atan2(yPrev - yNext, .92);
    baseCampGroup.add(plank);
  }

  // Black Asphalt Pump Track Loops with non-overlapping aligned tan dirt berm skirts
  function buildBasePumpBand(
    loop: PumpLoop,
    closed: boolean,
    sideMode: 'left' | 'right' | 'center',
    halfW: number,
    skirtWidth: number,
    bermExtra: number,
    mat: THREE.Material,
    yInner: number,
    yOuter: number
  ) {
    const across = sideMode === 'center' ? 6 : 4;
    const stride = across + 1;
    const verts: number[] = [], idx: number[] = [];
    const ringCount = closed ? loop.count : loop.count + 1;
    for (let i = 0; i < ringCount; i++) {
      const c = loop.centers[i], r = loop.rights[i];
      const turn = loop.turns[i];
      const absTurn = Math.abs(turn);
      const turnMag = absTurn > .09 ? Math.pow(smooth(.09, .52, absTurn), .8) : 0;
      const leftExt = turn > 0 ? turnMag * bermExtra : 0;
      const rightExt = turn < 0 ? turnMag * bermExtra : 0;

      const lat0 = sideMode === 'left'
        ? -halfW - skirtWidth - leftExt
        : sideMode === 'right'
          ? halfW - .04
          : -halfW;
      const lat1 = sideMode === 'left'
        ? -halfW + .04
        : sideMode === 'right'
          ? halfW + skirtWidth + rightExt
          : halfW;

      for (let j = 0; j <= across; j++) {
        const u = j / across;
        const lat = THREE.MathUtils.lerp(lat0, lat1, u);
        const yOff = sideMode === 'left'
          ? THREE.MathUtils.lerp(yOuter, yInner, u)
          : sideMode === 'right'
            ? THREE.MathUtils.lerp(yInner, yOuter, u)
            : yInner;
        const wx = c.x + r.x * lat, wz = c.z + r.z * lat;
        verts.push(wx, baseTrailHeight(wx, wz) + yOff, wz);
      }
    }
    const segs = loop.count;
    for (let i = 0; i < segs; i++) {
      const iNext = closed ? (i + 1) % loop.count : i + 1;
      for (let j = 0; j < across; j++) {
        const a = i * stride + j, b = iNext * stride + j;
        idx.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    baseCampGroup.add(new THREE.Mesh(geo, mat));
  }

  basePumpLoops.forEach((loop, li) => {
    const closed = loop.closed;
    const hw = loop.width * .5;
    const layer = li * .003;
    const skirtLayer = closed ? layer : -.005;
    buildBasePumpBand(loop, closed, 'left', hw, 2.8, 2.4, dirt, .082 + skirtLayer, .028 + skirtLayer);
    buildBasePumpBand(loop, closed, 'right', hw, 2.8, 2.4, dirt, .082 + skirtLayer, .028 + skirtLayer);
    buildBasePumpBand(loop, closed, 'center', hw, 0, 0, asphaltMat, .092 + layer, .092 + layer);
    buildBasePumpBand(loop, closed, 'center', hw * .42, 0, 0, asphaltCenter, .105 + layer, .105 + layer);
  });

  // Jump lip flags across the 3 dirt jump lines
  for (const [fx, fz, fcol] of [
    [-22, -1898, 0xe97843], [-22, -1930, 0xd86246], [-22, -1962, 0xe97843],
    [2, -1898, 0xf4cb72], [2, -1928, 0xf4cb72], [2, -1959, 0xe97843],
    [26, -1912, 0x589b6e], [26, -1938, 0xf4cb72], [26, -1966, 0xe97843],
  ] as const) {
    for (const side of [-1, 1]) {
      const px = fx + side * 4.8;
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(.08, .12, 2.8, 5), bridgeRailMat);
      pole.position.set(px, baseTrailHeight(px, fz) + 1.4, fz);
      baseCampGroup.add(pole);
      const flag = new THREE.Mesh(new THREE.PlaneGeometry(1.5, .65), flatMaterial(fcol));
      flag.position.set(px - side * .6, baseTrailHeight(px, fz) + 2.45, fz);
      baseCampGroup.add(flag);
    }
  }

  // Covered Wooden Pavilion / Shade Gazebo at pump-track junction (-61.5, -1914)
  {
    const gx = -61.5, gz = -1914, gy = baseTrailHeight(gx, gz);
    const gazebo = new THREE.Group();
    gazebo.position.set(gx, gy, gz);
    const deck = new THREE.Mesh(new THREE.BoxGeometry(5.6, .28, 5.6), bridgeWood);
    deck.position.y = .14;
    gazebo.add(deck);
    for (const sx of [-2.4, 2.4]) {
      for (const sz of [-2.4, 2.4]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(.24, 3.1, .24), bridgeRailMat);
        post.position.set(sx, 1.7, sz);
        gazebo.add(post);
      }
    }
    const roof = new THREE.Mesh(new THREE.ConeGeometry(4.6, 1.5, 4), materialFactory(0x2d373d, 'wood'));
    roof.position.y = 3.95;
    roof.rotation.y = Math.PI / 4;
    gazebo.add(roof);
    const bench = new THREE.Mesh(new THREE.BoxGeometry(3.2, .45, .8), bridgeWood);
    bench.position.set(0, .5, 0);
    gazebo.add(bench);
    baseCampGroup.add(gazebo);
  }

  // Timber Perimeter Fence along lower-west pump loop (x=-88..-52, z=-1975..-2022)
  for (let i = Math.floor(outerPumpLoop.count * .64); i <= Math.floor(outerPumpLoop.count * .80); i += 2) {
    const c = outerPumpLoop.centers[i], r = outerPumpLoop.rights[i], t = outerPumpLoop.tangents[i];
    const fx = c.x - r.x * 4.2, fz = c.z - r.z * 4.2;
    if (basePumpLoops.some(lp => { nearestPumpPoint(lp, fx, fz); return _pumpHit.distSq < 17.6; })) continue;
    const fy = baseTrailHeight(fx, fz);
    const post = new THREE.Mesh(new THREE.BoxGeometry(.18, 1.25, .18), bridgeRailMat);
    post.position.set(fx, fy + .6, fz);
    baseCampGroup.add(post);
    const rail = new THREE.Mesh(new THREE.BoxGeometry(.12, .14, 3.8), bridgeWood);
    rail.position.set(fx, fy + .95, fz);
    rail.rotation.y = Math.atan2(-t.x, -t.z);
    baseCampGroup.add(rail);
  }

  // Trail Crew Camper Van & Picnic Benches near north-west staging apron (-90, -1838)
  {
    const vx = -92, vz = -1834, vy = baseTrailHeight(vx, vz);
    const van = new THREE.Group();
    van.position.set(vx, vy, vz);
    van.rotation.y = .42;
    const body = new THREE.Mesh(new THREE.BoxGeometry(2.3, 1.85, 5.2), materialFactory(0xdfded4, 'metal'));
    body.position.y = 1.25;
    van.add(body);
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(2.34, .35, 5.22), materialFactory(0xe97843, 'metal'));
    stripe.position.y = 1.05;
    van.add(stripe);
    const cab = new THREE.Mesh(new THREE.BoxGeometry(2.1, .75, 1.5), materialFactory(0x263f46, 'metal'));
    cab.position.set(0, 1.65, 1.35);
    van.add(cab);
    const wheelGeo = new THREE.CylinderGeometry(.42, .42, .32, 10);
    wheelGeo.rotateZ(Math.PI / 2);
    for (const wx of [-1.05, 1.05]) {
      for (const wz of [-1.6, 1.5]) {
        const w = new THREE.Mesh(wheelGeo, asphaltMat);
        w.position.set(wx, .42, wz);
        van.add(w);
      }
    }
    baseCampGroup.add(van);
  }

  group.add(baseCampGroup);

  // 11 Wooden Plank Bridges crossing the River at z = -1740
  const plankGeo = new THREE.BoxGeometry(bridgeHalfW * 2, .22, 1.35);
  for (const bx of bridgeXs) {
    const bridgeGroup = new THREE.Group();
    bridgeGroup.name = `River plank bridge ${bx}`;
    for (let bz = -bridgeHalfL; bz <= bridgeHalfL; bz += 1.55) {
      const worldZ = bridgeZ + bz;
      const plank = new THREE.Mesh(plankGeo, bridgeWood);
      plank.position.set(bx, baseTrailHeight(bx, worldZ) + .04, worldZ);
      bridgeGroup.add(plank);
    }
    for (const side of [-1, 1]) {
      for (let bz = -bridgeHalfL + 1; bz <= bridgeHalfL - 1; bz += 5) {
        const worldZ = bridgeZ + bz;
        const post = new THREE.Mesh(new THREE.BoxGeometry(.24, 1.3, .24), bridgeRailMat);
        post.position.set(bx + side * (bridgeHalfW - .2), baseTrailHeight(bx, worldZ) + .6, worldZ);
        bridgeGroup.add(post);
      }
      const rail = new THREE.Mesh(new THREE.BoxGeometry(.16, .16, bridgeHalfL * 2), bridgeRailMat);
      rail.position.set(bx + side * (bridgeHalfW - .2), bridgeDeckY + 1.55, bridgeZ);
      bridgeGroup.add(rail);
    }
    group.add(bridgeGroup);
  }

  // Spatial collider grid for trees & large boulders
  const colliderBucket = 32;
  const colliderGrid = new Map<string, WorldCollider[]>();
  function addCollider(x: number, z: number, radius: number, kind: 'tree' | 'rock') {
    const key = `${Math.floor(x / colliderBucket)},${Math.floor(z / colliderBucket)}`;
    let list = colliderGrid.get(key);
    if (!list) { list = []; colliderGrid.set(key, list); }
    list.push({ x, z, radius, kind });
  }
  for (const pc of pendingPropColliders) addCollider(pc.x, pc.z, pc.radius, pc.kind);
  // Base Camp Gazebo posts & bench (-61.5, -1914) + Camper Van (-92, -1834)
  for (const sx of [-2.4, 2.4]) for (const sz of [-2.4, 2.4]) addCollider(-61.5 + sx, -1914 + sz, .32, 'rock');
  addCollider(-61.5, -1914, .85, 'rock');
  for (const off of [-1.4, 0, 1.4]) addCollider(-92 + Math.sin(.42) * off, -1834 + Math.cos(.42) * off, 1.2, 'rock');
  function queryColliders(x: number, z: number, radius: number, out: WorldCollider[]): WorldCollider[] {
    out.length = 0;
    const minBx = Math.floor((x - radius) / colliderBucket);
    const maxBx = Math.floor((x + radius) / colliderBucket);
    const minBz = Math.floor((z - radius) / colliderBucket);
    const maxBz = Math.floor((z + radius) / colliderBucket);
    for (let bz = minBz; bz <= maxBz; bz++) {
      for (let bx = minBx; bx <= maxBx; bx++) {
        const list = colliderGrid.get(`${bx},${bz}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) out.push(list[i]);
      }
    }
    return out;
  }

  const trunkMat = materialFactory(0x675845, 'wood');
  const leafMat = materialFactory(0x587b68, 'foliage');
  const leafLight = materialFactory(0x829769, 'foliage');
  const scenery: Array<{ mesh: THREE.InstancedMesh; items: Array<{ position: THREE.Vector3; scale: THREE.Vector3; angle: number }>; distance: number }> = [];
  function instances(geo: THREE.BufferGeometry, mat: THREE.Material, items: Array<{ position: THREE.Vector3; scale: THREE.Vector3; angle: number }>, distance: number) {
    if (!items.length) return null;
    const mesh = new THREE.InstancedMesh(geo, mat, items.length);
    for (let i = 0; i < items.length; i++) {
      dummy.position.copy(items[i].position);
      dummy.scale.copy(items[i].scale).multiplyScalar(1 - smooth(distance * .82, distance, Math.hypot(items[i].position.x, items[i].position.z)));
      dummy.rotation.set(0, items[i].angle, 0);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    mesh.computeBoundingSphere();
    group.add(mesh);
    scenery.push({ mesh, items, distance });
    return mesh;
  }

  addOutline(instances(rockGeo, rockMat, cobbleItems, 280)!, .65);

  const trunkGeo = new THREE.CylinderGeometry(.11, .21, 1, 5); trunkGeo.translate(0, .42, 0);
  const canopyGeo = new THREE.ConeGeometry(1, 1, 7); canopyGeo.translate(0, .5, 0);

  for (let chunk = 0; chunk < 12; chunk++) {
    const trunks: Array<{ position: THREE.Vector3; scale: THREE.Vector3; angle: number }> = [];
    const leaves: typeof trunks = [], upper: typeof trunks = [], rocks: typeof trunks = [];
    for (let i = 0; i < 310; i++) {
      const tr = trails[i % trails.length];
      const s = tr.length * (chunk + random()) / 12;
      const idx = Math.min(tr.count, Math.floor(s / tr.ds));
      const side = random() > .5 ? 1 : -1;
      const lateral = side * (11 + random() ** 1.3 * 95);
      const px = tr.centers[idx].x + tr.rights[idx].x * lateral;
      const pz = tr.centers[idx].z + tr.rights[idx].z * lateral;
      if (nearestTrail(px, pz).distance < 12.0 || nearBypass(px, pz, 12.0) || nearEasterEgg(px, pz, 11) || Math.abs(pz - bridgeZ) < 24 || Math.hypot(px - PARK_X, pz - PARK_Z) < 125 || (Math.abs(px - BASE_X) < 134 && pz < -1796 && pz > -2076) || Math.hypot(px, pz) < 24) continue;
      const py = baseTrailHeight(px, pz);
      if (py > 460 && random() > .25) continue;
      const p = new THREE.Vector3(px, py - .85, pz);
      const h = 7 + random() * 12, w = 2.6 + random() * 3.5, angle = random() * 6.28;
      trunks.push({ position: p.clone(), scale: new THREE.Vector3(1.2, h * .65, 1.2), angle });
      leaves.push({ position: p.clone().add(new THREE.Vector3(0, h * .25, 0)), scale: new THREE.Vector3(w, h * .65, w), angle });
      upper.push({ position: p.clone().add(new THREE.Vector3(0, h * .52, 0)), scale: new THREE.Vector3(w * .72, h * .55, w * .72), angle: angle + .3 });
      addCollider(px, pz, .45, 'tree');
    }
    for (let i = 0; i < 38; i++) {
      const tr = trails[i % trails.length];
      const s = tr.length * (chunk + random()) / 12;
      const idx = Math.min(tr.count, Math.floor(s / tr.ds));
      const side = random() > .5 ? 1 : -1;
      const px = tr.centers[idx].x + tr.rights[idx].x * side * (12 + random() * 38);
      const pz = tr.centers[idx].z + tr.rights[idx].z * side * (12 + random() * 38);
      if (nearestTrail(px, pz).distance < 12.5 || nearBypass(px, pz, 12.5) || nearEasterEgg(px, pz, 11) || Math.abs(pz - bridgeZ) < 22 || Math.hypot(px - PARK_X, pz - PARK_Z) < 125 || (Math.abs(px - BASE_X) < 134 && pz < -1796 && pz > -2076) || Math.hypot(px, pz) < 22) continue;
      const size = .6 + random() * 2.5;
      const sp = size * .85;
      const minY = Math.min(baseTrailHeight(px, pz), baseTrailHeight(px + sp, pz), baseTrailHeight(px - sp, pz), baseTrailHeight(px, pz + sp), baseTrailHeight(px, pz - sp));
      rocks.push({ position: new THREE.Vector3(px, minY - size * .28, pz), scale: new THREE.Vector3(size * 1.4, size * .7, size), angle: random() * 6.28 });
      addCollider(px, pz, size * .72, 'rock');
    }
    instances(trunkGeo, trunkMat, trunks, 650);
    instances(canopyGeo, leafMat, leaves, 650);
    const upMesh = instances(canopyGeo, leafLight, upper, 650);
    if (upMesh) addOutline(upMesh, .65);
    const rkMesh = instances(rockGeo, rockMat, rocks, 430);
    if (rkMesh) addOutline(rkMesh, .8);
  }

  for (let sector = 0; sector < 8; sector++) {
    const trunks: Array<{ position: THREE.Vector3; scale: THREE.Vector3; angle: number }> = [];
    const leaves: typeof trunks = [], upper: typeof trunks = [], rocks: typeof trunks = [];
    const zStart = -2000 + sector * 290;
    for (let i = 0; i < 210; i++) {
      const x = (random() - .5) * 2380;
      const z = zStart + random() * 290;
      if (nearestTrail(x, z).distance < 13.5 || nearBypass(x, z, 12.5) || nearEasterEgg(x, z, 11) || Math.abs(z - bridgeZ) < 25 || Math.hypot(x - PARK_X, z - PARK_Z) < 125 || (Math.abs(x - BASE_X) < 134 && z < -1796 && z > -2076) || Math.hypot(x, z) < 24) continue;
      const y = baseTrailHeight(x, z);
      if (y > 460 && random() > .18) continue;
      const p = new THREE.Vector3(x, y - .95, z);
      const h = 8 + random() * 14, w = 2.8 + random() * 3.8, angle = random() * 6.28;
      trunks.push({ position: p.clone(), scale: new THREE.Vector3(1.25, h * .65, 1.25), angle });
      leaves.push({ position: p.clone().add(new THREE.Vector3(0, h * .25, 0)), scale: new THREE.Vector3(w, h * .65, w), angle });
      upper.push({ position: p.clone().add(new THREE.Vector3(0, h * .52, 0)), scale: new THREE.Vector3(w * .72, h * .55, w * .72), angle: angle + .3 });
      addCollider(x, z, .48, 'tree');
    }
    for (let i = 0; i < 40; i++) {
      const x = (random() - .5) * 2380;
      const z = zStart + random() * 290;
      if (nearestTrail(x, z).distance < 14 || nearBypass(x, z, 13.0) || nearEasterEgg(x, z, 11) || Math.abs(z - bridgeZ) < 22 || Math.hypot(x - PARK_X, z - PARK_Z) < 125 || (Math.abs(x - BASE_X) < 134 && z < -1796 && z > -2076) || Math.hypot(x, z) < 22) continue;
      const size = .8 + random() * 2.8;
      const sp = size * .85;
      const minY = Math.min(baseTrailHeight(x, z), baseTrailHeight(x + sp, z), baseTrailHeight(x - sp, z), baseTrailHeight(x, z + sp), baseTrailHeight(x, z - sp));
      rocks.push({ position: new THREE.Vector3(x, minY - size * .30, z), scale: new THREE.Vector3(size * 1.35, size * .75, size), angle: random() * 6.28 });
      addCollider(x, z, size * .72, 'rock');
    }
    instances(trunkGeo, trunkMat, trunks, 680);
    instances(canopyGeo, leafMat, leaves, 680);
    const upMesh = instances(canopyGeo, leafLight, upper, 680);
    if (upMesh) addOutline(upMesh, .65);
    const rkMesh = instances(rockGeo, rockMat, rocks, 450);
    if (rkMesh) addOutline(rkMesh, .8);
  }

  // Grassy cut banks and flowers along all trails
  const grassGeo = new THREE.BufferGeometry();
  grassGeo.setAttribute('position', new THREE.Float32BufferAttribute([-.3, 0, 0, 0, 1, 0, .15, 0, 0, 0, 0, -.3, 0, .8, .05, 0, 0, .3], 3));
  grassGeo.computeVertexNormals();
  const grassMat = materialFactory(0x6e8a57, 'foliage');
  grassMat.side = THREE.DoubleSide;
  for (let chunk = 0; chunk < 8; chunk++) {
    const grass: Array<{ position: THREE.Vector3; scale: THREE.Vector3; angle: number }> = [];
    for (let i = 0; i < 560; i++) {
      const tr = trails[i % trails.length];
      const s = tr.length * (chunk + random()) / 8;
      const idx = Math.min(tr.count, Math.floor(s / tr.ds));
      const side = random() > .5 ? 1 : -1;
      const lat = side * (tr.width * .65 + random() * 14);
      const px = tr.centers[idx].x + tr.rights[idx].x * lat;
      const pz = tr.centers[idx].z + tr.rights[idx].z * lat;
      if (nearBypass(px, pz, 11.5)) continue;
      const a = .6 + random();
      grass.push({ position: new THREE.Vector3(px, baseTrailHeight(px, pz) - .06, pz), scale: new THREE.Vector3(a, a, a), angle: random() * 6.28 });
    }
    instances(grassGeo, grassMat, grass, 200);
  }
  const flowerGeo = new THREE.IcosahedronGeometry(.22, 0), flowerMat = materialFactory(0xf4cb67, 'foliage');
  const flowers: Array<{ position: THREE.Vector3; scale: THREE.Vector3; angle: number }> = [];
  for (let i = 0; i < 520; i++) {
    const tr = trails[i % trails.length];
    const s = tr.length * (.12 + random() * .85);
    const idx = Math.min(tr.count, Math.floor(s / tr.ds));
    const lat = (random() > .5 ? 1 : -1) * (tr.width * .65 + random() * 14);
    const px = tr.centers[idx].x + tr.rights[idx].x * lat;
    const pz = tr.centers[idx].z + tr.rights[idx].z * lat;
    if (nearBypass(px, pz, 11.5)) continue;
    flowers.push({ position: new THREE.Vector3(px, baseTrailHeight(px, pz) + .12, pz), scale: new THREE.Vector3(1, 1, 1), angle: 0 });
  }
  instances(flowerGeo, flowerMat, flowers, 150);

  // Paper mountain horizons
  const ridgeColors = [0x668f88, 0x8eaaa0, 0xb6c3ac, 0xd7d7b9];
  for (let layer = 3; layer >= 0; layer--) {
    const vertices: number[] = [], indices: number[] = [], depth = -2250 - layer * 680;
    for (let i = 0; i <= 36; i++) {
      const x = -5500 + i / 36 * 11000;
      const y = 180 + layer * 45 + noise(i * .37, layer + 8) * 490 + Math.max(0, Math.sin(i * 1.3 + layer)) * 200;
      vertices.push(x, -350, depth, x, y, depth);
    }
    for (let i = 0; i < 36; i++) { const a = i * 2; indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, flatMaterial(ridgeColors[layer]));
    mesh.name = 'Paper mountain horizon';
    group.add(mesh);
  }

  // Open-world trailhead arch & jump-lip flags across trails
  function labelTexture(text: string, sub: string) {
    const canvas = document.createElement('canvas');
    canvas.width = 1024; canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#263f46'; ctx.fillRect(0, 0, 1024, 256);
    ctx.strokeStyle = '#f5dc99'; ctx.lineWidth = 12; ctx.strokeRect(10, 10, 1004, 236);
    ctx.fillStyle = '#f9e5ac'; ctx.textAlign = 'center';
    ctx.font = '900 italic 108px sans-serif'; ctx.fillText(text, 512, 145);
    ctx.font = '600 32px sans-serif'; ctx.fillText(sub, 512, 211);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }
  const gateMat = materialFactory(0x263f46, 'metal'), gateGold = materialFactory(0xf3cc77, 'metal');
  function arch(x: number, z: number, yaw: number, text: string, sub: string) {
    const g = new THREE.Group();
    g.position.set(x, baseTrailHeight(x, z), z);
    g.rotation.y = yaw;
    const h = 6.8, w = 12.8;
    for (const side of [-1, 1]) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(.14, .22, h, 6), gateMat);
      pole.position.set(side * w / 2, h / 2, 0); g.add(pole);
      const px = x + Math.cos(yaw) * (side * w / 2);
      const pz = z - Math.sin(yaw) * (side * w / 2);
      addCollider(px, pz, .35, 'tree');
      const cap = new THREE.Mesh(new THREE.ConeGeometry(.38, .8, 5), gateGold);
      cap.position.set(side * w / 2, h + .2, 0); g.add(cap);
    }
    const panel = new THREE.Mesh(new THREE.BoxGeometry(w + .5, 1.9, .16), gateMat);
    panel.position.y = h; g.add(panel);
    const face = new THREE.Mesh(new THREE.PlaneGeometry(w, 1.65), flatMaterial(0xffffff, labelTexture(text, sub)));
    face.position.set(0, h, .095); g.add(face);
    group.add(g);
  }
  const startSm = sample(3);
  const startYaw = Math.atan2(-startSm.tangent.x, -startSm.tangent.z);
  arch(startSm.position.x + startSm.tangent.x * 11, startSm.position.z + startSm.tangent.z * 11, startYaw, 'FREERIDE', 'MT. KOMOREBI · BIKE PARK');
  arch(330, -1422, 0, 'SKILLS PARK', 'PUMP · DROPS · SKINNIES');
  arch(0, -1804, 0, 'BASE CAMP', 'PUMP TRACK · DIRT JUMPS');

  // Elevated Base Camp Billboard Sign on north-west staging corner (-102, -1820)
  {
    const bx = -102, bz = -1820, by = baseTrailHeight(bx, bz);
    const billboard = new THREE.Group();
    billboard.position.set(bx, by, bz);
    billboard.rotation.y = .48;
    for (const sx of [-2.8, 2.8]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(.22, .28, 7.5, 6), gateMat);
      post.position.set(sx, 3.75, 0);
      billboard.add(post);
    }
    const boardBox = new THREE.Mesh(new THREE.BoxGeometry(9.6, 3.8, .35), gateMat);
    boardBox.position.y = 6.2;
    billboard.add(boardBox);
    const signFace = new THREE.Mesh(
      new THREE.PlaneGeometry(9.1, 3.4),
      flatMaterial(0xffffff, labelTexture('BASE CAMP', 'ASPHALT PUMP · DIRT JUMP ARENA')),
    );
    signFace.position.set(0, 6.2, .20);
    billboard.add(signFace);
    const signBack = signFace.clone();
    signBack.position.set(0, 6.2, -.20);
    signBack.rotation.y = Math.PI;
    billboard.add(signBack);
    group.add(billboard);
  }

  // Alpine Summit Lookout Deck, Trail Map Kiosk & Granite Cairn flanking the summit pass
  {
    const summitGroup = new THREE.Group();
    summitGroup.name = 'Summit lookout & cairn';
    // Trail Map Kiosk on west side of summit clearing
    const kx = -9.5, kz = 3.5;
    const ky = baseTrailHeight(kx, kz);
    for (const sx of [-1.2, 1.2]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(.22, 2.8, .22), bridgeRailMat);
      post.position.set(kx + sx, ky + 1.3, kz);
      summitGroup.add(post);
    }
    const roof = new THREE.Mesh(new THREE.BoxGeometry(3.2, .16, 1.1), bridgeWood);
    roof.position.set(kx, ky + 2.75, kz);
    roof.rotation.x = .18;
    summitGroup.add(roof);
    const kioskBack = new THREE.Mesh(new THREE.BoxGeometry(2.58, 1.18, .22), bridgeWood);
    kioskBack.position.set(kx, ky + 1.85, kz);
    summitGroup.add(kioskBack);
    const board = new THREE.Mesh(new THREE.PlaneGeometry(2.5, 1.1), flatMaterial(0xffffff, labelTexture('MT. KOMOREBI', 'ELEV 440M · 34 TRAILS + 2 PARKS'), THREE.FrontSide));
    board.position.set(kx, ky + 1.85, kz - .14);
    board.rotation.y = Math.PI;
    summitGroup.add(board);
    const boardFront = board.clone();
    boardFront.position.set(kx, ky + 1.85, kz + .14);
    boardFront.rotation.y = 0;
    summitGroup.add(boardFront);

    // Stacked granite alpine cairn on east edge of summit clearing
    const cx = 10.5, cz = 4.5, cy = baseTrailHeight(cx, cz);
    for (const [rScale, yOff] of [[1.35, .35], [1.0, .95], [.68, 1.45], [.42, 1.85]] as const) {
      const stone = new THREE.Mesh(rockGeo, slabMat);
      stone.position.set(cx, cy + yOff, cz);
      stone.scale.set(rScale * 1.2, rScale * .55, rScale);
      summitGroup.add(stone);
    }

    // Flanking granite summit boulders on surrounding alpine shoulders (outside trail tread)
    for (const [bx, bz, sc] of [
      [-18, 12, 2.6], [19, 14, 2.9], [-24, -14, 2.3], [22, -18, 2.5], [-14, 24, 3.1], [16, 22, 2.7],
    ] as const) {
      const b = new THREE.Mesh(rockGeo, rockMat);
      b.position.set(bx, baseTrailHeight(bx, bz) + sc * .2, bz);
      b.scale.set(sc * 1.3, sc * .75, sc);
      b.rotation.y = bx * .4;
      summitGroup.add(b);
    }
    group.add(summitGroup);
  }

  function jumpFlags(tr: BuiltTrail, frac: number, colorHex: number) {
    const idx = Math.min(tr.count, Math.floor(tr.count * frac));
    const c = tr.centers[idx], t = tr.tangents[idx], r = tr.rights[idx];
    const yaw = Math.atan2(-t.x, -t.z);
    const hw = tr.width * .5;
    for (const side of [-1, 1]) {
      for (const offset of [hw + 3.8, hw + 5.2, hw + 6.6]) {
        const px = c.x + r.x * side * offset, pz = c.z + r.z * side * offset;
        if (!isClearOfTrailsAndParks(px, pz, 3.5)) continue;
        const py = baseTrailHeight(px, pz);
        const poleGroup = new THREE.Group();
        poleGroup.position.set(px, py, pz);
        poleGroup.rotation.y = yaw;
        const post = new THREE.Mesh(new THREE.CylinderGeometry(.1, .15, 3.2, 5), gateMat);
        post.position.y = 1.6; poleGroup.add(post);
        const flag = new THREE.Mesh(new THREE.PlaneGeometry(1.9, .8), flatMaterial(colorHex));
        flag.position.set(-side * .85, 2.8, 0); poleGroup.add(flag);
        group.add(poleGroup);
        break;
      }
    }
  }
  jumpFlags(mainBaseTrail, .062, 0x589b6e);
  jumpFlags(mainBaseTrail, .151, 0xf4cb72);
  jumpFlags(mainBaseTrail, .288, 0xd86246);
  jumpFlags(mainBaseTrail, .372, 0xe97843);
  jumpFlags(mainBaseTrail, .408, 0xf4cb72);
  jumpFlags(mainBaseTrail, .534, 0xe97843);
  jumpFlags(mainBaseTrail, .682, 0xd86246);
  jumpFlags(mainBaseTrail, .784, 0xf4cb72);
  jumpFlags(mainBaseTrail, .819, 0xe97843);
  jumpFlags(mainBaseTrail, .896, 0xf4cb72);
  jumpFlags(westTrail, .135, 0xf4cb72);
  jumpFlags(westTrail, .253, 0xf4cb72);
  jumpFlags(westTrail, .313, 0xe97843);
  jumpFlags(westTrail, .848, 0xe97843);
  jumpFlags(eastTrail, .125, 0xf4cb72);
  jumpFlags(eastTrail, .252, 0xf4cb72);
  jumpFlags(eastTrail, .327, 0xf4cb72);
  jumpFlags(eastTrail, .402, 0xd86246);
  jumpFlags(eastTrail, .682, 0xd86246);
  jumpFlags(eastTrail, .752, 0xd86246);
  jumpFlags(eastTrail, .830, 0xe97843);
  jumpFlags(riverTrail, .595, 0x589b6e);
  jumpFlags(riverTrail, .615, 0xf4cb72);
  jumpFlags(skillsAccessTrail, .225, 0x589b6e);
  jumpFlags(alpineTrail, .415, 0x589b6e);
  jumpFlags(shadowTrail, .372, 0xd86246);
  jumpFlags(shadowTrail, .474, 0xe97843);
  jumpFlags(shadowTrail, .672, 0xd86246);
  jumpFlags(shadowTrail, .748, 0xf4cb72);
  jumpFlags(shadowTrail, .813, 0xe97843);
  jumpFlags(sunriseTrail, .155, 0xf4cb72);
  jumpFlags(sunriseTrail, .263, 0xf4cb72);
  jumpFlags(sunriseTrail, .403, 0xe97843);
  jumpFlags(sunriseTrail, .472, 0xd86246);
  jumpFlags(sunriseTrail, .782, 0xd86246);
  jumpFlags(glacierWestTrail, .233, 0xf4cb72);
  jumpFlags(glacierWestTrail, .353, 0xe97843);
  jumpFlags(glacierWestTrail, .495, 0xf4cb72);
  jumpFlags(glacierWestTrail, .742, 0xd86246);
  jumpFlags(glacierWestTrail, .810, 0xe97843);
  jumpFlags(westCanyonTrail, .252, 0xd86246);
  jumpFlags(westCanyonTrail, .574, 0xe97843);
  jumpFlags(westCanyonTrail, .662, 0xd86246);
  jumpFlags(westCanyonTrail, .803, 0xe97843);
  jumpFlags(glacierEastTrail, .223, 0xf4cb72);
  jumpFlags(glacierEastTrail, .363, 0xe97843);
  jumpFlags(glacierEastTrail, .732, 0xd86246);
  jumpFlags(glacierEastTrail, .815, 0xe97843);
  jumpFlags(eastBluffTrail, .145, 0xf4cb72);
  jumpFlags(eastBluffTrail, .422, 0xd86246);
  jumpFlags(eastBluffTrail, .554, 0xe97843);
  jumpFlags(eastBluffTrail, .642, 0xd86246);
  jumpFlags(eastBluffTrail, .833, 0xe97843);
  jumpFlags(woodsFlowTrail, .415, 0xf4cb72);
  jumpFlags(woodsFlowTrail, .655, 0x589b6e);
  jumpFlags(eastGladeTrail, .203, 0xf4cb72);
  jumpFlags(eastGladeTrail, .333, 0xe97843);
  jumpFlags(eastGladeTrail, .645, 0xe97843);
  jumpFlags(northRidgeTrail, .703, 0xf4cb72);
  jumpFlags(nwGlacierTrail, .452, 0xd86246);
  jumpFlags(nwGlacierTrail, .564, 0xe97843);
  jumpFlags(nwGlacierTrail, .662, 0xd86246);
  jumpFlags(nwGlacierTrail, .793, 0xf4cb72);
  jumpFlags(neBluffTrail, .145, 0xf4cb72);
  jumpFlags(neBluffTrail, .532, 0xd86246);
  jumpFlags(neBluffTrail, .644, 0xe97843);
  jumpFlags(neBluffTrail, .722, 0xd86246);
  jumpFlags(westChuteTrail, .632, 0xd86246);
  jumpFlags(westChuteTrail, .734, 0xe97843);
  jumpFlags(eastChuteTrail, .305, 0xf4cb72);
  jumpFlags(eastChuteTrail, .622, 0xd86246);
  jumpFlags(eastChuteTrail, .754, 0xe97843);
  jumpFlags(innerWestTrail, .555, 0x589b6e);
  jumpFlags(innerWestTrail, .753, 0xf4cb72);
  jumpFlags(innerEastTrail, .443, 0x589b6e);
  jumpFlags(innerEastTrail, .743, 0xf4cb72);
  jumpFlags(southWestReturnTrail, .643, 0x589b6e);
  jumpFlags(southEastReturnTrail, .243, 0x589b6e);

  // Turquoise valley stream spanning the full valley width
  const stream = new THREE.Mesh(new THREE.PlaneGeometry(2450, 24), materialFactory(0x79b6b2, 'water'));
  stream.name = 'Valley stream';
  stream.rotation.x = -Math.PI / 2;
  stream.position.set(0, 10, bridgeZ);
  group.add(stream);
  const waterGlints = new THREE.InstancedMesh(new THREE.PlaneGeometry(5, .3), flatMaterial(0xe7e8bd), 140);
  for (let i = 0; i < 140; i++) {
    dummy.position.set((random() - .5) * 2150, 10.06, bridgeZ + (random() - .5) * 16);
    dummy.rotation.set(-Math.PI / 2, 0, 0);
    dummy.scale.set(.5 + random() * 2, 1, 1);
    dummy.updateMatrix();
    waterGlints.setMatrixAt(i, dummy.matrix);
  }
  group.add(waterGlints);

  function trailLandmark(id: string, name: string, subtitle: string, tr: BuiltTrail, frac: number): Landmark {
    const idx = Math.min(tr.count, Math.floor(tr.count * frac));
    const c = tr.centers[idx], t = tr.tangents[idx];
    return { id, name, subtitle, x: c.x, z: c.z, yaw: Math.atan2(-t.x, -t.z) };
  }

  const landmarks: Landmark[] = [
    trailLandmark('northpeak', 'NORTH PEAK', 'BLUE · ALPINE SUMMIT 545M', northRidgeTrail, .04),
    { id: 'summit', name: 'SUMMIT PEAK', subtitle: 'TRAILHEAD · 440M', x: 0, z: 0, yaw: startYaw },
    trailLandmark('westpeak', 'WEST PEAK', '◆ BLACK · GLACIER BOWL 490M', glacierWestTrail, .01),
    trailLandmark('eastpeak', 'EAST PEAK', '◆ BLACK · EAST RIDGE 485M', glacierEastTrail, .01),
    trailLandmark('nwglacier', 'NORTHWEST CHUTE', '◆◆ PRO · DUAL GAPS & ROCK STEPS', nwGlacierTrail, .32),
    trailLandmark('nebluff', 'NORTHEAST RIDGE', '◆◆ PRO · CANYON GAPS & SHARK-FIN', neBluffTrail, .32),
    trailLandmark('westcanyon', 'WEST CANYON', '◆◆ PRO · ENDURO GAPS & SKINNY', westCanyonTrail, .34),
    trailLandmark('alpinecrest', 'ALPINE CREST', 'GREEN · FLOW + SIDE SKINNY', alpineTrail, .36),
    trailLandmark('westchute', 'PINE CREEK GULLY', '◆ BLACK · GAP, LOG & DROP', westChuteTrail, .40),
    trailLandmark('innerwest', 'HIDDEN HOLLOW', 'GREEN · FLOW + SIDE HITS', innerWestTrail, .44),
    trailLandmark('cedar', 'CEDAR OVERLOOK', 'BLUE · BRIDGES + SIDE GAP', westTrail, .11),
    trailLandmark('shadowpine', 'SHADOW PINE', '◆◆ PRO · WOODS GAPS & TECH', shadowTrail, .26),
    trailLandmark('woodsflow', 'WOODS FLOW', 'GREEN · FLOW + SIDE LOG RIDE', woodsFlowTrail, .30),
    trailLandmark('skytable', 'SKY TABLE', '◆ BLACK · WHALE-TAIL · FIN · DROP · BRIDGE', mainBaseTrail, .385),
    trailLandmark('innereast', 'FERN VALLEY', 'GREEN · FLOW + SIDE SKY-BRIDGE', innerEastTrail, .44),
    trailLandmark('eastjump', 'EAST JUMP LINE', '◆ BLACK · GAPS & SHARK-FIN', eastTrail, .225),
    trailLandmark('sunriseglade', 'SUNRISE GLADE', '◆◆ PRO · BIG-AIR GAPS & BRIDGE', sunriseTrail, .25),
    trailLandmark('eastchute', 'MAPLE COULOIR', '◆ BLACK · CANYON GAP & FIN', eastChuteTrail, .36),
    trailLandmark('eastglade', 'EAST GLADE', 'BLUE · DROP + SIDE SHARK-FIN', eastGladeTrail, .30),
    trailLandmark('sunsetbluff', 'SUNSET BLUFF', '◆◆ PRO · DUAL GAPS & TECH', eastBluffTrail, .34),
    trailLandmark('eastwall', 'EAST WALLRIDE', '◆ BLACK · TIMBER BERM EXIT', eastTrail, .525),
    trailLandmark('northshore', 'TIMBER CROSSING', 'BLUE · NORTH-SHORE BRIDGE', westTrail, .485),
    trailLandmark('seesaw', 'TEETER-TOTTER', 'GREEN · SIDE BALANCED SEESAW', crossTrail, .18),
    { id: 'skillspark', name: 'SKILLS PARK', subtitle: 'PUMP · DROPS · SKINNIES', x: 330, z: -1425, yaw: 0 },
    { id: 'river', name: 'RIVER BRIDGE', subtitle: 'GREEN · VALLEY CROSSING', x: 0, z: bridgeZ + 32, yaw: 0 },
    trailLandmark('southwestreturn', 'WEST VALLEY', 'GREEN · FLOW + SIDE DROP', southWestReturnTrail, .50),
    trailLandmark('southeastreturn', 'EAST VALLEY', 'GREEN · FLOW + SIDE SKINNY', southEastReturnTrail, .50),
    { id: 'basecamp', name: 'BASE CAMP', subtitle: 'PUMP TRACK · DIRT JUMPS', x: 0, z: -1806, yaw: 0 },
  ];

  for (const lm of landmarks.slice(1)) {
    const rx = Math.cos(lm.yaw), rz = -Math.sin(lm.yaw);
    const tx = -Math.sin(lm.yaw), tz = -Math.cos(lm.yaw);
    let px = 0, pz = 0, latChosen = 1, found = false;
    outer: for (const along of [0, -10, 10]) {
      for (const lat of [9.5, -9.5, 12.5, -12.5, 15.5, -15.5]) {
        const cx = lm.x + rx * lat + tx * along;
        const cz = lm.z + rz * lat + tz * along;
        if (isClearOfTrailsAndParks(cx, cz, 3.5)) {
          px = cx; pz = cz; latChosen = lat; found = true;
          break outer;
        }
      }
    }
    if (!found) continue;
    const post = new THREE.Group();
    post.position.set(px, baseTrailHeight(px, pz), pz);
    post.rotation.y = lm.yaw;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(.1, .14, 3.6, 5), gateMat);
    pole.position.y = 1.8;
    const banner = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 1.0), flatMaterial(0xf4cb72));
    banner.position.set(latChosen >= 0 ? -1.2 : 1.2, 3.0, 0);
    post.add(pole, banner);
    group.add(post);
  }

  const trailPaths = trails.map(tr => {
    const pts: Array<{ x: number; z: number }> = [];
    const step = Math.max(1, Math.floor(tr.count / 36));
    for (let i = 0; i <= tr.count; i += step) {
      pts.push({ x: tr.centers[i].x, z: tr.centers[i].z });
    }
    const last = tr.centers[tr.count];
    pts.push({ x: last.x, z: last.z });
    return pts;
  });
  for (const loop of [outerPumpLoop, innerPumpLoop]) {
    const pts: Array<{ x: number; z: number }> = [];
    const step = Math.max(1, Math.floor(loop.count / 36));
    for (let i = 0; i <= loop.count; i += step) {
      pts.push({ x: loop.centers[i].x, z: loop.centers[i].z });
    }
    pts.push({ x: loop.centers[0].x, z: loop.centers[0].z });
    trailPaths.push(pts);
  }
  const trailDifficulties: TrailDifficulty[] = [...trails.map(t => t.difficulty), 'blue', 'green'];

  // Bike Park Dynamic Features: 3D Speed Boost Strips & Gap/Skinny/Wallride Callout Zones
  const parkZones: ParkZone[] = [];
  // (boostStripSpecs hoisted above the 2D OBB layout pass)
  const padBaseMat = materialFactory(0x21353b, 'wood');
  const padChevronMat = flatMaterial(0xf5b755);
  const padGlowMat = flatMaterial(0xe97843);
  for (const spec of boostStripSpecs) {
    const idx = THREE.MathUtils.clamp(Math.floor(spec.tr.count * spec.frac), 2, spec.tr.count - 2);
    const c = spec.tr.centers[idx];
    const t = spec.tr.tangents[idx];
    const yaw = Math.atan2(-t.x, -t.z);
    const y0 = height(c.x, c.z);
    const yF = height(c.x + t.x * 3, c.z + t.z * 3);
    const yB = height(c.x - t.x * 3, c.z - t.z * 3);
    const pitch = Math.atan2(yF - yB, 6);

    const padGroup = new THREE.Group();
    padGroup.position.set(c.x, Math.max(y0, (yF + yB) * 0.5) + 0.07, c.z);
    padGroup.rotation.set(pitch, yaw, 0, 'YXZ');

    const deck = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.14, 7.6), padBaseMat);
    padGroup.add(deck);
    for (let k = -1; k <= 1; k++) {
      const zOff = k * 2.1;
      for (const side of [-1, 1]) {
        const chev = new THREE.Mesh(new THREE.BoxGeometry(1.04, 0.18, 0.42), padChevronMat);
        chev.position.set(side * 0.44, 0.03, zOff);
        chev.rotation.y = -side * 0.55;
        padGroup.add(chev);
      }
    }
    for (const side of [-1, 1]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.24, 7.6), padGlowMat);
      rail.position.set(side * 1.46, 0.06, 0);
      padGroup.add(rail);
    }
    group.add(padGroup);

    parkZones.push({
      id: spec.id,
      kind: 'speedpad',
      name: spec.name,
      x: c.x,
      y: y0,
      z: c.z,
      tx: t.x,
      tz: t.z,
      halfW: 2.3,
      halfL: 4.5,
      points: 90,
    });
  }

  for (let i = 0; i < optionalFeatures.length; i++) {
    const opt = optionalFeatures[i];
    if (
      opt.kind !== 'gap' && opt.kind !== 'skinny'
      && opt.kind !== 'sharkfin' && opt.kind !== 'drop' && opt.kind !== 'skybridge'
      && opt.kind !== 'stepup' && opt.kind !== 'stepdown'
      && opt.kind !== 'rockgarden' && opt.kind !== 'rockslab'
      && opt.kind !== 'chute' && opt.kind !== 'offcamber' && opt.kind !== 'aframe'
    ) continue;
    const idx = THREE.MathUtils.clamp(Math.round(opt.centerS / opt.trail.ds), 0, opt.trail.count);
    const c = opt.trail.centers[idx];
    const t = opt.trail.tangents[idx];
    const r = opt.trail.rights[idx];
    const latOff = opt.kind === 'sharkfin'
      ? (opt.hardOnSide ? opt.sideOffset : -opt.bSide * 1.85)
      : opt.sideOffset;
    const gx = c.x + r.x * latOff;
    const gz = c.z + r.z * latOff;
    const gy = height(gx, gz);
    const label = opt.kind === 'gap' ? `${opt.trail.name} GAP`
      : opt.kind === 'sharkfin' ? `${opt.trail.name} SHARK-FIN`
        : opt.kind === 'drop' ? `${opt.trail.name} DROP`
          : opt.kind === 'skybridge' ? `${opt.trail.name} SKY-BRIDGE`
            : opt.kind === 'stepup' ? `${opt.trail.name} STEP-UP`
              : opt.kind === 'stepdown' ? `${opt.trail.name} STEP-DOWN`
                : opt.kind === 'rockgarden' ? `${opt.trail.name} ROCK GARDEN`
                  : opt.kind === 'rockslab' ? `${opt.trail.name} ROCK SLAB`
                    : opt.kind === 'chute' ? `${opt.trail.name} DIRT CHUTE`
                      : opt.kind === 'offcamber' ? `${opt.trail.name} OFF-CAMBER`
                        : opt.kind === 'aframe' ? `${opt.trail.name} A-FRAME`
                          : `${opt.trail.name} SKINNY`;
    parkZones.push({
      id: `${opt.kind}_${i}`,
      kind: opt.kind,
      name: label,
      x: gx,
      y: gy,
      z: gz,
      tx: t.x,
      tz: t.z,
      halfW: opt.kind === 'gap' ? 5.2
        : opt.kind === 'stepup' || opt.kind === 'stepdown' || opt.kind === 'chute' ? 4.6
          : opt.kind === 'rockslab' || opt.kind === 'rockgarden' || opt.kind === 'offcamber' ? 4.0
            : opt.kind === 'sharkfin' || opt.kind === 'drop' ? 3.8
              : opt.kind === 'aframe' ? 2.8
                : 2.3,
      halfL: opt.kind === 'gap' ? 12.0
        : opt.kind === 'skybridge' ? 18.0
          : opt.kind === 'offcamber' || opt.kind === 'chute' ? 15.0
            : opt.kind === 'stepup' || opt.kind === 'stepdown' || opt.kind === 'rockslab' ? 13.0
              : opt.kind === 'rockgarden' || opt.kind === 'aframe' ? 11.5
                : opt.kind === 'sharkfin' ? 10.5
                  : opt.kind === 'drop' ? 9.0
                    : 8.5,
      points: opt.kind === 'gap' ? 250
        : opt.kind === 'stepdown' ? 250
          : opt.kind === 'stepup' || opt.kind === 'skybridge' ? 240
            : opt.kind === 'sharkfin' ? 230
              : opt.kind === 'chute' ? 220
                : opt.kind === 'rockslab' || opt.kind === 'drop' ? 210
                  : opt.kind === 'aframe' ? 200
                    : opt.kind === 'offcamber' ? 195
                      : opt.kind === 'rockgarden' ? 185
                        : 180,
    });
  }

  for (let i = 0; i < whaleTailSpecs.length; i++) {
    const wt = whaleTailSpecs[i];
    const idx = THREE.MathUtils.clamp(Math.floor(wt.tr.count * wt.lipFrac), 0, wt.tr.count);
    const c = wt.tr.centers[idx];
    const t = wt.tr.tangents[idx];
    parkZones.push({
      id: `whaletail_${i}`,
      kind: 'whaletail',
      name: `${wt.tr.name} WHALE-TAIL`,
      x: c.x,
      y: height(c.x, c.z),
      z: c.z,
      tx: t.x,
      tz: t.z,
      halfW: 4.0,
      halfL: 11.5,
      points: 240,
    });
  }

  for (let i = 0; i < wallrides.length; i++) {
    const wr = wallrides[i];
    const idx = THREE.MathUtils.clamp(Math.floor(wr.trail.count * wr.frac), 0, wr.trail.count);
    const c = wr.trail.centers[idx];
    const t = wr.trail.tangents[idx];
    const r = wr.trail.rights[idx];
    const wx = c.x + r.x * wr.side * (wr.trail.width * .62);
    const wz = c.z + r.z * wr.side * (wr.trail.width * .62);
    const wy = height(wx, wz);
    parkZones.push({
      id: `wallride_${i}`,
      kind: 'wallride',
      name: `${wr.trail.name} WALLRIDE`,
      x: wx,
      y: wy,
      z: wz,
      tx: t.x,
      tz: t.z,
      halfW: 4.5,
      halfL: wr.span * 0.45,
      points: 160,
    });
  }

  // ==================== HIDDEN HARD-TRAIL EASTER EGGS (3D SCULPTURES) ====================
  // Handcrafted multi-part cel-shaded landmarks tucked off-tread on black & pro trails.
  // Never plotted on #mini-map or listed in #landmark-list before discovery.
  const eggFloaters: Array<{ mesh: THREE.Object3D; baseY: number; phase: number; amp: number }> = [];
  const eggGoldMat = materialFactory(0xf2be44, 'metal');
  const eggVermilionMat = materialFactory(0xc84736, 'wood');
  const eggCreamMat = materialFactory(0xf4ead2, 'cloth');
  const eggGlowAmber = flatMaterial(0xffcf6a);
  const eggGlowCyan = flatMaterial(0x63f0e8);
  const eggDarkMat = materialFactory(0x21292e, 'metal');
  const eggSilverMat = materialFactory(0xc8d4d8, 'metal');
  const eggDuckMat = materialFactory(0xfad438, 'helmet');
  const eggOrangeMat = materialFactory(0xe97843, 'metal');
  const eggRedMat = materialFactory(0xd6453a, 'cloth');
  const eggWaterMat = materialFactory(0x52a8a4, 'water');
  const eggMossMat = materialFactory(0x4d734b, 'foliage');
  const eggBrownMat = materialFactory(0x6b4b32, 'wood');

  const eggSoilMat = materialFactory(0x7c6a4f, 'dirt');
  const eggGrassMat = materialFactory(0x6e8f58, 'foliage');

  for (let eggIdx = 0; eggIdx < eggPlacements.length; eggIdx++) {
    const ep = eggPlacements[eggIdx];
    const gy = baseTrailHeight(ep.x, ep.z);
    // Match the rendered clipmap mesh surface (`yy - .16`) so zero gap ever appears beneath props
    const renderY = gy - .16;
    const eggGroup = new THREE.Group();
    eggGroup.name = `Hidden Easter Egg: ${ep.id}`;
    eggGroup.position.set(ep.x, renderY, ep.z);
    eggGroup.rotation.y = ep.yaw + (ep.sideChosen === 1 ? -Math.PI * .35 : Math.PI * .35);

    // Deep buried foundation collar so edges seamlessly blend into the terraced pocket on every angle
    const padR = (ep.id === 'egg_ufo' || ep.id === 'egg_giant_duck') ? 5.1 : 4.5;
    const skirtMat = ep.id === 'egg_ufo' ? slabMat
      : ep.id === 'egg_giant_duck' ? eggMossMat
        : ep.id === 'egg_golden_bike' || ep.id === 'egg_spirit_bell' ? slabMat
          : eggSoilMat;
    const skirt = new THREE.Mesh(new THREE.CylinderGeometry(padR * .94, padR * 1.18, 1.75, 16), skirtMat);
    skirt.position.set(0, -.86, 0);
    eggGroup.add(skirt);

    // Organic ring of perimeter mossy boulders, dirt stones & grass tufts seated directly into terrain
    const ringCount = 10;
    for (let ri = 0; ri < ringCount; ri++) {
      const a = (ri / ringCount) * Math.PI * 2 + eggIdx * .7;
      const dist = padR * (.86 + ((ri * 37 + eggIdx * 13) % 10) * .032);
      const wx = ep.x + Math.cos(a) * dist;
      const wz = ep.z + Math.sin(a) * dist;
      const wy = baseTrailHeight(wx, wz) - .26;
      const sc = .58 + ((ri * 29 + eggIdx * 11) % 10) * .065;
      const stone = new THREE.Mesh(rockSlabGeo, ri % 3 === 0 ? rockMat : slabMat);
      stone.position.set(wx, wy, wz);
      stone.scale.set(sc * 1.25, sc * .58, sc * .98);
      stone.rotation.set(.12, a, (ri % 2 ? .08 : -.08));
      group.add(stone);

      if (ri % 2 === 0) {
        const tx = wx + Math.cos(a + .32) * .75;
        const tz = wz + Math.sin(a + .32) * .75;
        const tuft = new THREE.Mesh(new THREE.ConeGeometry(.38 * sc, .78 * sc, 5), eggGrassMat);
        tuft.position.set(tx, baseTrailHeight(tx, tz) - .04, tz);
        tuft.rotation.y = a;
        group.add(tuft);
      }
    }

    if (ep.id === 'egg_golden_bike') {
      // Vermilion Torii Gate + stone plinth + miniature golden DH bike sculpture + stone lantern
      for (const sx of [-2.2, 2.2]) {
        const pillar = new THREE.Mesh(new THREE.CylinderGeometry(.22, .26, 4.6, 8), eggVermilionMat);
        pillar.position.set(sx, 2.1, -1.6);
        eggGroup.add(pillar);
        const foot = new THREE.Mesh(new THREE.CylinderGeometry(.34, .38, .65, 8), eggDarkMat);
        foot.position.set(sx, .2, -1.6);
        eggGroup.add(foot);
      }
      const lowerBeam = new THREE.Mesh(new THREE.BoxGeometry(5.8, .28, .28), eggVermilionMat);
      lowerBeam.position.set(0, 3.65, -1.6);
      const topBeam = new THREE.Mesh(new THREE.BoxGeometry(6.8, .42, .48), eggVermilionMat);
      topBeam.position.set(0, 4.45, -1.6);
      const capBeam = new THREE.Mesh(new THREE.BoxGeometry(7.2, .18, .58), eggDarkMat);
      capBeam.position.set(0, 4.7, -1.6);
      eggGroup.add(lowerBeam, topBeam, capBeam);

      const plinth = new THREE.Mesh(new THREE.BoxGeometry(3.1, .95, 1.5), slabMat);
      plinth.position.set(0, .35, .1);
      eggGroup.add(plinth);
      const bike = new THREE.Group();
      bike.position.set(0, 1.48, .1);
      for (const wx of [-.92, .92]) {
        const tire = new THREE.Mesh(new THREE.TorusGeometry(.52, .10, 8, 18), eggDarkMat);
        tire.position.set(wx, -.05, 0);
        const rim = new THREE.Mesh(new THREE.TorusGeometry(.40, .05, 6, 16), eggGoldMat);
        rim.position.set(wx, -.05, 0);
        bike.add(tire, rim);
      }
      const downTube = new THREE.Mesh(new THREE.BoxGeometry(1.1, .11, .10), eggGoldMat);
      downTube.position.set(.1, .28, 0); downTube.rotation.z = .55;
      const topTube = new THREE.Mesh(new THREE.BoxGeometry(1.1, .10, .09), eggGoldMat);
      topTube.position.set(-.05, .64, 0); topTube.rotation.z = .12;
      const fork = new THREE.Mesh(new THREE.BoxGeometry(.10, 1.05, .16), eggGoldMat);
      fork.position.set(.68, .35, 0); fork.rotation.z = .36;
      const bar = new THREE.Mesh(new THREE.BoxGeometry(.10, .10, .86), eggGoldMat);
      bar.position.set(.50, .85, 0);
      const saddle = new THREE.Mesh(new THREE.BoxGeometry(.34, .09, .18), eggDarkMat);
      saddle.position.set(-.58, .75, 0);
      bike.add(downTube, topTube, fork, bar, saddle);
      eggGroup.add(bike);
      eggFloaters.push({ mesh: bike, baseY: 1.48, phase: .3, amp: .12 });

      const lantBase = new THREE.Mesh(new THREE.BoxGeometry(.58, 1.05, .58), slabMat);
      lantBase.position.set(2.3, .45, .85);
      const lantCore = new THREE.Mesh(new THREE.BoxGeometry(.40, .38, .40), eggGlowAmber);
      lantCore.position.set(2.3, 1.15, .85);
      const lantRoof = new THREE.Mesh(new THREE.ConeGeometry(.55, .42, 4), slabMat);
      lantRoof.position.set(2.3, 1.54, .85); lantRoof.rotation.y = Math.PI / 4;
      eggGroup.add(lantBase, lantCore, lantRoof);
    } else if (ep.id === 'egg_ramen_cart') {
      // Secret Summit Tea & Ramen Cart with striped awning, lantern & stools
      const baseDeck = new THREE.Mesh(new THREE.BoxGeometry(4.8, .24, 3.6), bridgeWood);
      baseDeck.position.y = -.04;
      const cartBody = new THREE.Mesh(new THREE.BoxGeometry(3.2, 1.35, 1.75), bridgeWood);
      cartBody.position.set(0, .95, -.2);
      const counter = new THREE.Mesh(new THREE.BoxGeometry(3.6, .16, 2.1), eggCreamMat);
      counter.position.set(0, 1.66, -.15);
      eggGroup.add(baseDeck, cartBody, counter);
      for (const sx of [-1.45, 1.45]) {
        const wheel = new THREE.Mesh(new THREE.CylinderGeometry(.52, .52, .16, 12), bridgeRailMat);
        wheel.rotation.x = Math.PI / 2;
        wheel.position.set(sx, .48, .78);
        eggGroup.add(wheel);
        for (const sz of [-.95, .65]) {
          const post = new THREE.Mesh(new THREE.BoxGeometry(.12, 2.6, .12), bridgeRailMat);
          post.position.set(sx, 2.0, sz);
          eggGroup.add(post);
        }
      }
      for (let i = 0; i < 6; i++) {
        const stripe = new THREE.Mesh(new THREE.BoxGeometry(.62, .14, 2.35), i % 2 === 0 ? eggVermilionMat : eggCreamMat);
        stripe.position.set(-1.55 + i * .62, 3.25, -.15);
        stripe.rotation.x = .14;
        eggGroup.add(stripe);
      }
      const lantern = new THREE.Mesh(new THREE.CylinderGeometry(.22, .22, .54, 10), eggGlowAmber);
      lantern.position.set(1.68, 2.55, .82);
      eggGroup.add(lantern);
      const bowl = new THREE.Mesh(new THREE.CylinderGeometry(.30, .18, .24, 10), eggRedMat);
      bowl.position.set(-.45, 1.86, .12);
      const soup = new THREE.Mesh(new THREE.CylinderGeometry(.25, .25, .04, 10), eggGlowAmber);
      soup.position.set(-.45, 1.98, .12);
      eggGroup.add(bowl, soup);
      for (const sx of [-.8, .8]) {
        const seat = new THREE.Mesh(new THREE.CylinderGeometry(.32, .32, .14, 8), bridgeWood);
        seat.position.set(sx, .72, 1.3);
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(.14, .18, .7, 6), bridgeRailMat);
        leg.position.set(sx, .35, 1.3);
        eggGroup.add(seat, leg);
      }
    } else if (ep.id === 'egg_ufo') {
      // Tilted crashed saucer with glowing cyan dome, ring beacons & scorched crater stones
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const stone = new THREE.Mesh(rockGeo, slabMat);
        stone.position.set(Math.cos(a) * 3.8, .12, Math.sin(a) * 3.8);
        stone.scale.set(1.05, .52, .85);
        stone.rotation.y = a;
        eggGroup.add(stone);
      }
      const saucer = new THREE.Group();
      saucer.position.set(0, 1.15, 0);
      saucer.rotation.set(.26, .4, -.28);
      const hull = new THREE.Mesh(new THREE.CylinderGeometry(2.8, 3.2, .72, 16), eggSilverMat);
      const rim = new THREE.Mesh(new THREE.TorusGeometry(3.05, .20, 8, 20), eggDarkMat);
      rim.rotation.x = Math.PI / 2;
      const dome = new THREE.Mesh(new THREE.SphereGeometry(1.35, 12, 8, 0, Math.PI * 2, 0, Math.PI * .52), eggGlowCyan);
      dome.position.y = .32;
      const ant = new THREE.Mesh(new THREE.CylinderGeometry(.05, .07, 1.5, 6), eggDarkMat);
      ant.position.set(.5, 1.85, -.3); ant.rotation.z = -.25;
      const tip = new THREE.Mesh(new THREE.SphereGeometry(.16, 8, 6), eggGlowCyan);
      tip.position.set(.68, 2.55, -.3);
      saucer.add(hull, rim, dome, ant, tip);
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        const stud = new THREE.Mesh(new THREE.SphereGeometry(.18, 6, 6), eggGlowCyan);
        stud.position.set(Math.cos(a) * 2.55, .25, Math.sin(a) * 2.55);
        saucer.add(stud);
      }
      eggGroup.add(saucer);
    } else if (ep.id === 'egg_builder_stash') {
      // 1986 Trail Builder Stash: stacked pallets, orange tool chest, shovel, toadstools & gnome
      const pallet1 = new THREE.Mesh(new THREE.BoxGeometry(2.8, .28, 2.0), bridgeWood);
      pallet1.position.set(-.6, .14, -.4);
      const chest = new THREE.Mesh(new THREE.BoxGeometry(1.75, .95, .95), eggOrangeMat);
      chest.position.set(-.6, .75, -.4); chest.rotation.y = .12;
      const lid = new THREE.Mesh(new THREE.BoxGeometry(1.82, .22, 1.02), eggDarkMat);
      lid.position.set(-.6, 1.28, -.4); lid.rotation.y = .12;
      const handle = new THREE.Mesh(new THREE.BoxGeometry(.09, 2.3, .09), bridgeRailMat);
      handle.position.set(.95, 1.1, -.35); handle.rotation.z = -.32;
      const blade = new THREE.Mesh(new THREE.BoxGeometry(.44, .58, .08), eggSilverMat);
      blade.position.set(1.25, .28, -.35); blade.rotation.z = -.32;
      eggGroup.add(pallet1, chest, lid, handle, blade);
      for (const [mx, mz, sc] of [[1.4, .9, 1.0], [2.1, .2, .75], [-2.1, .8, .85], [-1.5, 1.6, .68], [.4, 1.7, .78]] as const) {
        const stem = new THREE.Mesh(new THREE.CylinderGeometry(.11 * sc, .15 * sc, .45 * sc, 6), eggCreamMat);
        stem.position.set(mx, .22 * sc, mz);
        const cap = new THREE.Mesh(new THREE.ConeGeometry(.42 * sc, .38 * sc, 8), eggRedMat);
        cap.position.set(mx, .56 * sc, mz);
        eggGroup.add(stem, cap);
      }
      // Friendly trail gnome standing guard
      const gBody = new THREE.Mesh(new THREE.CylinderGeometry(.28, .38, .85, 8), eggWaterMat);
      gBody.position.set(1.1, .42, .9);
      const gHead = new THREE.Mesh(new THREE.SphereGeometry(.26, 8, 6), eggCreamMat);
      gHead.position.set(1.1, .98, .9);
      const gHat = new THREE.Mesh(new THREE.ConeGeometry(.34, .75, 8), eggRedMat);
      gHat.position.set(1.1, 1.48, .9);
      eggGroup.add(gBody, gHead, gHat);
    } else if (ep.id === 'egg_yeti_camp') {
      // Sasquatch Basecamp: boulder den, campfire ring, skis & oversized footprint stones
      const denRock = new THREE.Mesh(rockGeo, slabMat);
      denRock.position.set(0, 1.3, -2.1);
      denRock.scale.set(3.4, 2.2, 2.1);
      eggGroup.add(denRock);
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2;
        const st = new THREE.Mesh(rockGeo, rockMat);
        st.position.set(Math.cos(a) * .95, .14, Math.sin(a) * .95 + .3);
        st.scale.set(.34, .24, .32);
        eggGroup.add(st);
      }
      const flame = new THREE.Mesh(new THREE.ConeGeometry(.48, 1.05, 6), eggGlowAmber);
      flame.position.set(0, .58, .3);
      eggGroup.add(flame);
      eggFloaters.push({ mesh: flame, baseY: .58, phase: 1.7, amp: .08 });
      for (const sx of [-.24, .24]) {
        const ski = new THREE.Mesh(new THREE.BoxGeometry(.18, 2.9, .08), eggDuckMat);
        ski.position.set(1.95 + sx, 1.35, -1.0);
        ski.rotation.set(-.22, 0, .14);
        eggGroup.add(ski);
      }
      for (let i = 0; i < 4; i++) {
        const fp = new THREE.Mesh(new THREE.BoxGeometry(.48, .08, .95), eggDarkMat);
        fp.position.set(-1.6 + (i % 2 ? .55 : -.2), .06, .8 + i * 1.15);
        fp.rotation.y = i * .12 - .2;
        eggGroup.add(fp);
      }
    } else if (ep.id === 'egg_spirit_bell') {
      // Spirit Bell Overhang: heavy timber bell gantry, brass bell, cairns & floating wisps
      for (const sx of [-1.8, 1.8]) {
        const pL = new THREE.Mesh(new THREE.BoxGeometry(.28, 4.4, .28), bridgeRailMat);
        pL.position.set(sx, 2.1, 0);
        eggGroup.add(pL);
      }
      const ridge = new THREE.Mesh(new THREE.BoxGeometry(4.8, .34, .36), bridgeRailMat);
      ridge.position.set(0, 4.2, 0);
      const roof = new THREE.Mesh(new THREE.ConeGeometry(3.4, 1.25, 4), eggDarkMat);
      roof.position.set(0, 4.95, 0); roof.rotation.y = Math.PI / 4;
      const bell = new THREE.Mesh(new THREE.CylinderGeometry(.55, .95, 1.45, 12), eggGoldMat);
      bell.position.set(0, 2.85, 0);
      const bellRing = new THREE.Mesh(new THREE.TorusGeometry(.96, .10, 6, 16), eggGoldMat);
      bellRing.position.set(0, 2.14, 0); bellRing.rotation.x = Math.PI / 2;
      eggGroup.add(ridge, roof, bell, bellRing);
      for (const cx of [-2.8, 2.8]) {
        for (const [rs, yo] of [[.72, .22], [.50, .62], [.32, .94]] as const) {
          const stone = new THREE.Mesh(rockGeo, slabMat);
          stone.position.set(cx, yo, 1.1);
          stone.scale.set(rs * 1.2, rs * .5, rs);
          eggGroup.add(stone);
        }
      }
      for (const [wx, wy, wz, ph] of [[-1.3, 1.9, 1.4, 0.2], [1.4, 2.3, 1.3, 2.1], [0, 1.5, 2.2, 4.0]] as const) {
        const wisp = new THREE.Mesh(new THREE.OctahedronGeometry(.26, 0), eggGlowAmber);
        wisp.position.set(wx, wy, wz);
        eggGroup.add(wisp);
        eggFloaters.push({ mesh: wisp, baseY: wy, phase: ph, amp: .22 });
      }
    } else if (ep.id === 'egg_giant_duck') {
      // Golden Ducky Spring: turquoise alpine pool, giant yellow rubber duck + tiny crown + reeds
      const pool = new THREE.Mesh(new THREE.CylinderGeometry(2.9, 3.0, .18, 16), eggWaterMat);
      pool.position.set(0, .06, 0);
      eggGroup.add(pool);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const stone = new THREE.Mesh(rockGeo, rockMat);
        stone.position.set(Math.cos(a) * 3.05, .14, Math.sin(a) * 3.05);
        stone.scale.set(.75, .42, .65);
        eggGroup.add(stone);
      }
      const duck = new THREE.Group();
      duck.position.set(0, .65, 0);
      const body = new THREE.Mesh(new THREE.SphereGeometry(1.15, 12, 10), eggDuckMat);
      body.scale.set(1.0, .74, 1.28);
      const tail = new THREE.Mesh(new THREE.ConeGeometry(.55, .9, 8), eggDuckMat);
      tail.position.set(0, .35, -1.25); tail.rotation.x = -.95;
      const head = new THREE.Mesh(new THREE.SphereGeometry(.72, 12, 10), eggDuckMat);
      head.position.set(0, 1.05, .75);
      const bill = new THREE.Mesh(new THREE.BoxGeometry(.68, .22, .56), eggOrangeMat);
      bill.position.set(0, .92, 1.42);
      const crown = new THREE.Mesh(new THREE.CylinderGeometry(.34, .26, .34, 6), eggGoldMat);
      crown.position.set(0, 1.82, .75);
      duck.add(body, tail, head, bill, crown);
      for (const ex of [-.34, .34]) {
        const eye = new THREE.Mesh(new THREE.SphereGeometry(.11, 6, 6), eggDarkMat);
        eye.position.set(ex, 1.22, 1.32);
        duck.add(eye);
      }
      eggGroup.add(duck);
      eggFloaters.push({ mesh: duck, baseY: .65, phase: .8, amp: .09 });
      for (const [rx, rz] of [[-2.1, -1.8], [-1.7, -2.2], [2.2, -1.5], [1.9, 1.9]] as const) {
        const stem = new THREE.Mesh(new THREE.CylinderGeometry(.05, .07, 1.65, 5), eggMossMat);
        stem.position.set(rx, .8, rz);
        const top = new THREE.Mesh(new THREE.CylinderGeometry(.11, .11, .45, 6), eggBrownMat);
        top.position.set(rx, 1.55, rz);
        eggGroup.add(stem, top);
      }
    } else if (ep.id === 'egg_boombox_deck') {
      // Glacier Lo-Fi Deck: cedar lookout platform + giant retro 80s boombox + lantern
      const deck = new THREE.Mesh(new THREE.BoxGeometry(5.0, .28, 3.4), bridgeWood);
      deck.position.set(0, .1, 0);
      eggGroup.add(deck);
      const boom = new THREE.Mesh(new THREE.BoxGeometry(2.8, 1.55, .95), eggDarkMat);
      boom.position.set(0, 1.02, -.35);
      const eq = new THREE.Mesh(new THREE.BoxGeometry(1.05, .36, .08), eggGlowAmber);
      eq.position.set(0, 1.36, .16);
      const handle = new THREE.Mesh(new THREE.BoxGeometry(1.75, .14, .18), eggSilverMat);
      handle.position.set(0, 2.02, -.35);
      eggGroup.add(boom, eq, handle);
      for (const sx of [-.86, .86]) {
        const ring = new THREE.Mesh(new THREE.TorusGeometry(.46, .09, 6, 14), eggSilverMat);
        ring.position.set(sx, .98, .16);
        const cone = new THREE.Mesh(new THREE.CylinderGeometry(.38, .18, .16, 10), eggSilverMat);
        cone.rotation.x = Math.PI / 2;
        cone.position.set(sx, .98, .12);
        eggGroup.add(ring, cone);
      }
      const lBase = new THREE.Mesh(new THREE.CylinderGeometry(.22, .26, .48, 8), eggOrangeMat);
      lBase.position.set(1.85, .48, .65);
      const lGlow = new THREE.Mesh(new THREE.CylinderGeometry(.18, .18, .32, 8), eggGlowAmber);
      lGlow.position.set(1.85, .86, .65);
      eggGroup.add(lBase, lGlow);
    }

    group.add(eggGroup);
  }

  // Fast O(n) single-pass static mesh batcher into 400m spatial tiles by material.
  // Eliminates ~13,500 redundant draw calls per pass (shadow + MRT) with minimal startup cost.
  {
    const dynamicObjs = new Set<THREE.Object3D>();
    for (const ss of seesaws) if (ss.beam) dynamicObjs.add(ss.beam);
    for (const ef of eggFloaters) dynamicObjs.add(ef.mesh);
    const batchTargets = /^(Blueprint |Wooden A-Frame|North-Shore Sky-Bridge|Canyon Gap|Peeled Cedar Log|Armored Rock Garden|Timber whale-tail|Shark-Fin Hip|Steep Rock Slab|Step-Up Jump|Step-Down Jump|Terraced Rock|Steep Dirt Chute|Off-Camber Traverse|Split sign|Komorebi Skills Park|Komorebi Base Camp|River plank bridge|Trail timber A-frame|Summit lookout)/i;
    const isDynamicOrDescendant = (o: THREE.Object3D): boolean => {
      let cur: THREE.Object3D | null = o;
      while (cur && cur !== group) {
        if (dynamicObjs.has(cur)) return true;
        cur = cur.parent;
      }
      return false;
    };
    const isTexturedShader = (mat: THREE.Material): boolean => {
      const u = (mat as THREE.ShaderMaterial).uniforms;
      return !!(u && u.uHasMap && u.uHasMap.value > 0.5);
    };
    interface BatchBucket {
      mat: THREE.Material;
      renderOrder: number;
      vertCount: number;
      items: THREE.Mesh[];
      pos: Float32Array | null;
      nrm: Float32Array | null;
      cursor: number;
    }
    const buckets = new Map<string, BatchBucket>();
    const removedSet = new Set<THREE.Object3D>();
    const dirtyParents = new Set<THREE.Object3D>();
    group.updateMatrixWorld(true);

    const considerMesh = (obj: THREE.Object3D) => {
      if (!(obj instanceof THREE.Mesh) || obj instanceof THREE.InstancedMesh) return;
      if (obj.children.length > 0 || obj.name === 'ink hull') return;
      if (Array.isArray(obj.material)) return;
      if (isTexturedShader(obj.material)) return;
      if (isDynamicOrDescendant(obj)) return;
      const src = obj.geometry;
      if (!src || !src.attributes.position) return;
      const vCount = src.index ? src.index.count : src.attributes.position.count;
      if (vCount <= 0) return;
      // Avoid merging large high-vert terrain rings / ribbons
      if (vCount > 12000) return;
      const e = obj.matrixWorld.elements;
      const tx = Math.floor(e[12] / 400);
      const tz = Math.floor(e[14] / 400);
      const key = `${obj.material.uuid}|${obj.renderOrder}|${tx},${tz}`;
      let b = buckets.get(key);
      if (!b) {
        b = { mat: obj.material, renderOrder: obj.renderOrder, vertCount: 0, items: [], pos: null, nrm: null, cursor: 0 };
        buckets.set(key, b);
      }
      b.vertCount += vCount;
      b.items.push(obj);
      removedSet.add(obj);
      if (obj.parent) dirtyParents.add(obj.parent);
    };

    for (const top of group.children) {
      if (top instanceof THREE.InstancedMesh) continue;
      if (top.name && batchTargets.test(top.name)) {
        top.traverse(considerMesh);
      } else if (!top.name) {
        // Unnamed static trail props (flags, poles, markers) — skip dynamic meshes
        top.traverse(considerMesh);
      }
    }

    // Remove batched children in O(n) total (never calling parent.remove() in a loop)
    for (const parent of dirtyParents) {
      parent.children = parent.children.filter(c => !removedSet.has(c));
    }

    const normalMat = new THREE.Matrix3();
    const mergedGroup = new THREE.Group();
    mergedGroup.name = 'Batched static features';
    for (const b of buckets.values()) {
      if (b.items.length === 0 || b.vertCount === 0) continue;
      const posArr = new Float32Array(b.vertCount * 3);
      const nrmArr = new Float32Array(b.vertCount * 3);
      let cursor = 0;
      for (let i = 0; i < b.items.length; i++) {
        const m = b.items[i];
        const geo = m.geometry;
        if (!geo.attributes.normal) geo.computeVertexNormals();
        const pAttr = geo.attributes.position;
        const nAttr = geo.attributes.normal;
        const pSrc = pAttr.array as ArrayLike<number>;
        const nSrc = nAttr.array as ArrayLike<number>;
        const idx = geo.index ? (geo.index.array as ArrayLike<number>) : null;
        const count = idx ? idx.length : pAttr.count;
        const me = m.matrixWorld.elements;
        normalMat.getNormalMatrix(m.matrixWorld);
        const ne = normalMat.elements;
        const m0 = me[0], m1 = me[1], m2 = me[2];
        const m4 = me[4], m5 = me[5], m6 = me[6];
        const m8 = me[8], m9 = me[9], m10 = me[10];
        const m12 = me[12], m13 = me[13], m14 = me[14];
        const n0 = ne[0], n1 = ne[1], n2 = ne[2];
        const n3 = ne[3], n4 = ne[4], n5 = ne[5];
        const n6 = ne[6], n7 = ne[7], n8 = ne[8];
        for (let k = 0; k < count; k++) {
          const vi = (idx ? idx[k] : k) * 3;
          const x = pSrc[vi], y = pSrc[vi + 1], z = pSrc[vi + 2];
          posArr[cursor] = m0 * x + m4 * y + m8 * z + m12;
          posArr[cursor + 1] = m1 * x + m5 * y + m9 * z + m13;
          posArr[cursor + 2] = m2 * x + m6 * y + m10 * z + m14;
          const nx = nSrc[vi], ny = nSrc[vi + 1], nz = nSrc[vi + 2];
          let rnx = n0 * nx + n3 * ny + n6 * nz;
          let rny = n1 * nx + n4 * ny + n7 * nz;
          let rnz = n2 * nx + n5 * ny + n8 * nz;
          const len = Math.hypot(rnx, rny, rnz);
          if (len > 1e-6) { rnx /= len; rny /= len; rnz /= len; }
          else { rnx = 0; rny = 1; rnz = 0; }
          nrmArr[cursor] = rnx;
          nrmArr[cursor + 1] = rny;
          nrmArr[cursor + 2] = rnz;
          cursor += 3;
        }
      }
      const merged = new THREE.BufferGeometry();
      merged.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
      merged.setAttribute('normal', new THREE.BufferAttribute(nrmArr, 3));
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, b.mat);
      mesh.renderOrder = b.renderOrder;
      mergedGroup.add(mesh);
    }
    if (mergedGroup.children.length > 0) group.add(mergedGroup);
  }

  let frame = 0;
  let eggTime = 0;
  return {
    group,
    length: mainBaseTrail.length,
    bounds: { minX: -1250, maxX: 1250, minZ: -2150, maxZ: 450 },
    landmarks,
    easterEggs,
    trailPaths,
    trailDifficulties,
    parkZones,
    sample,
    height,
    surfaceAt,
    regionAt,
    queryColliders,
    interact(x: number, z: number, dt: number) {
      for (let si = 0; si < seesaws.length; si++) {
        const ss = seesaws[si];
        const dx = x - ss.origin.x, dz = z - ss.origin.z;
        const near = Math.abs(dx) <= 12 && Math.abs(dz) <= 12;
        const along = near ? dx * ss.tan.x + dz * ss.tan.z : 0;
        const lat = near ? Math.abs(dx * ss.right.x + dz * ss.right.z) : 99;
        const onBeam = near && Math.abs(along) <= ss.halfLen && lat <= ss.halfWidth;
        const torque = onBeam ? -along * .55 : (.08 + (ss.maxAngle - ss.angle) * 1.4);
        ss.vel = (ss.vel + torque * dt) * Math.exp(-3.2 * dt);
        ss.angle = THREE.MathUtils.clamp(ss.angle + ss.vel * dt, -ss.maxAngle, ss.maxAngle);
        if (ss.angle === ss.maxAngle || ss.angle === -ss.maxAngle) ss.vel *= -.15;
        if (ss.beam) ss.beam.rotation.x = ss.basePitch + ss.angle;
      }
    },
    update(camera, dt) {
      eggTime += dt;
      for (let i = 0; i < eggFloaters.length; i++) {
        const ef = eggFloaters[i];
        ef.mesh.position.y = ef.baseY + Math.sin(eggTime * 2.2 + ef.phase) * ef.amp;
      }
      frame++;
      const x = camera.position.x, z = camera.position.z;
      if (pendingRing < 0) {
        const nx = Math.round(x / 16) * 16, nz = Math.round(z / 16) * 16;
        if (nx !== clipX || nz !== clipZ) { pendingX = nx; pendingZ = nz; pendingRing = 0; }
      }
      if (pendingRing >= 0) {
        updateRing(rings[pendingRing], pendingX, pendingZ);
        pendingRing++;
        if (pendingRing === rings.length) {
          for (const ring of rings) {
            const old = ring.mesh.geometry;
            ring.mesh.geometry = ring.target;
            ring.target = old;
            ring.positions = old.attributes.position.array as Float32Array;
            ring.colors = old.attributes.color.array as Float32Array;
          }
          clipX = pendingX; clipZ = pendingZ; pendingRing = -1;
        }
      }
      const batch = scenery[frame % scenery.length];
      if (batch) {
        for (let i = 0; i < batch.items.length; i++) {
          const item = batch.items[i];
          const distance = Math.hypot(item.position.x - x, item.position.z - z);
          const scale = 1 - smooth(batch.distance * .82, batch.distance, distance);
          dummy.position.copy(item.position);
          dummy.rotation.set(0, item.angle, 0);
          dummy.scale.copy(item.scale).multiplyScalar(scale);
          dummy.updateMatrix();
          batch.mesh.setMatrixAt(i, dummy.matrix);
        }
        batch.mesh.instanceMatrix.needsUpdate = true;
      }
    },
  };
}
