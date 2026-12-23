import * as THREE from 'three';
import type { CustomBikeRig } from './bike-importer';

export type SurfaceType = 'rock' | 'dirt' | 'grass' | 'scree' | 'wood' | 'asphalt';
export type WeatherMode = 'DAWN' | 'GOLDEN' | 'RAIN' | 'FOG' | 'NIGHT';
export type TrailDifficulty = 'green' | 'blue' | 'black' | 'pro';

export interface TrackSample {
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  slope: number;
  width: number;
  surface: SurfaceType;
  section: string;
  curvature: number;
  jump: number;
}

export interface WorldCollider {
  x: number;
  z: number;
  radius: number;
  kind: 'tree' | 'rock';
}

export interface Landmark {
  id: string;
  name: string;
  subtitle: string;
  x: number;
  z: number;
  yaw: number;
}

export type ParkZoneKind =
  | 'speedpad' | 'gap' | 'skinny' | 'wallride' | 'sharkfin' | 'drop' | 'skybridge' | 'whaletail'
  | 'stepup' | 'stepdown' | 'rockgarden' | 'rockslab' | 'chute' | 'offcamber' | 'aframe';

export interface ParkZone {
  id: string;
  kind: ParkZoneKind;
  name: string;
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  halfW: number;
  halfL: number;
  points: number;
}

export interface EasterEgg {
  id: string;
  name: string;
  x: number;
  z: number;
  radius: number;
}

export interface World {
  group: THREE.Group;
  length: number;
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  landmarks: Landmark[];
  easterEggs?: EasterEgg[];
  trailPaths: Array<Array<{ x: number; z: number }>>;
  trailDifficulties?: TrailDifficulty[];
  parkZones: ParkZone[];
  sample(s: number, lateral?: number): TrackSample;
  height(x: number, z: number): number;
  surfaceAt(x: number, z: number): SurfaceType;
  regionAt(x: number, z: number): string;
  queryColliders(x: number, z: number, radius: number, out: WorldCollider[]): WorldCollider[];
  interact?(x: number, z: number, dt: number): void;
  update(camera: THREE.Camera, dt: number): void;
}

export interface InputState {
  steer: number;
  pedal: boolean;
  brake: boolean;
  crouch: boolean;
  hop: boolean;
  boost: boolean;
  manual: boolean;
  trick: number;
}

export interface PhysicsTuning {
  speedMul: number;
  pedalMul: number;
  hopMul: number;
  airSpinMul: number;
  springMul: number;
  dampMul: number;
  gripMul: number;
  rollDragMul: number;
}

export interface RiderState {
  id: number;
  name: string;
  color: number;
  s: number;
  lateral: number;
  speed: number;
  y: number;
  vy: number;
  airborne: boolean;
  airTime: number;
  pitch: number;
  roll: number;
  yaw: number;
  lean: number;
  whip: number;
  steerAngle: number;
  compression: number;
  frontCompression: number;
  rearCompression: number;
  cadence: number;
  crash: number;
  boost: number;
  score: number;
  trick: string;
  trickRotation: number;
  surface: SurfaceType;
  region: string;
  position: THREE.Vector3;
  velocity: THREE.Vector3;
}

export type LandingQuality = 'CLEAN' | 'GOOD' | 'SKETCHY';

export interface PhysicsEvent {
  type: 'land' | 'crash' | 'trick' | 'jump' | 'collide';
  force: number;
  score?: number;
  name?: string;
  quality?: LandingQuality;
  airTime?: number;
}

export type MaterialFactory = (color: number, kind?: string) => THREE.Material;

export interface RiderVisual {
  group: THREE.Group;
  setFirstPerson(enabled: boolean): void;
  setCustomBike(model: THREE.Object3D | null, hideRider?: boolean, rig?: CustomBikeRig | null): void;
  setColorway(frameHex: number, jerseyHex: number, accentHex: number): void;
  update(state: RiderState, dt: number, time: number): void;
}
