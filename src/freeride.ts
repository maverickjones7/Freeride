import * as THREE from 'three';
import { applySpeedBoost, createRiderState, resetPhysics, updatePhysics } from './physics';
import { getSavedRiderName } from './leaderboard';
import type {
  EasterEgg,
  InputState,
  Landmark,
  LandingQuality,
  ParkZoneKind,
  PhysicsEvent,
  PhysicsTuning,
  RiderState,
  World,
} from './types';

export type FreeridePhase = 'title' | 'riding' | 'paused';

const emptyInput = (): InputState => ({
  steer: 0, pedal: false, brake: false, crouch: false,
  hop: false, boost: false, manual: false, trick: 0,
});

export interface SessionMarker {
  x: number;
  y: number;
  z: number;
  yaw: number;
  label: string;
}

export interface ParkCallout {
  kind: ParkZoneKind;
  name: string;
  points: number;
}

export interface ComboSummary {
  count: number;
  multiplier: number;
  timer: number;
  maxTimer: number;
  points: number;
  history: string[];
  lastQuality: LandingQuality | '';
}

export interface SummitRunStatus {
  active: boolean;
  finished: boolean;
  elapsedSec: number;
  bestSec: number | null;
  lastSplitDeltaSec: number | null;
  checkpointIndex: number; // 0 = start, 1 = 600m, 2 = 1200m, 3 = valley finish
  justFinished: boolean;
  newBest: boolean;
  bonusPts: number;
}

export interface TrickBagStatus {
  landed: string[];
  total: number;
}

export interface FreerideUpdateResult {
  events: PhysicsEvent[];
  discoveredLandmark: Landmark | null;
  discoveredEasterEgg: EasterEgg | null;
  parkCallouts: ParkCallout[];
  comboBroken: boolean;
  comboBanked: { count: number; points: number } | null;
  summitMilestone: { kind: 'split' | 'finish'; label: string; elapsedSec: number; deltaSec: number | null; bonusPts: number; newBest: boolean } | null;
  newTrickMastered: string | null;
}

export interface SecretsStatus {
  foundIds: string[];
  foundNames: string[];
  total: number;
}

const SUMMIT_PB_KEY = 'sunbreak.summitBestSec.v1';
const SECRETS_KEY = 'sunbreak.secrets.v1';
export const TRACKED_TRICKS = [
  'BACKFLIP',
  'FRONTFLIP',
  '360 SPIN',
  'TAILWHIP',
  'SUPERMAN',
  'X-UP',
  'BARSPIN',
  'TABLETOP',
  'NO HANDER',
  'NAC-NAC',
] as const;

/** Open-world freeride session manager: single rider, landmark discovery, trick combos, park features, and drop markers. */
export class FreerideSession {
  readonly player: RiderState;
  phase: FreeridePhase = 'title';
  distance = 0;
  topSpeedKmh = 0;
  rideSeconds = 0;
  discovered = new Set<string>(['summit']);
  biggestAir = { height: 0, duration: 0 };
  marker: SessionMarker | null = null;
  bestCombo = 0;
  parkClearsCount = 0;

  comboCount = 0;
  comboMultiplier = 1;
  comboTimer = 0;
  readonly comboMaxTimer = 4.2;
  comboPoints = 0;
  comboHistory: string[] = [];
  lastLandingQuality: LandingQuality | '' = '';

  summitRunActive = false;
  summitRunFinished = false;
  summitRunArmed = true;
  summitRunSec = 0;
  summitCheckpoint = 0;
  summitBestSec: number | null = null;
  summitLastDeltaSec: number | null = null;
  private masteredTricks = new Set<string>();
  private discoveredSecrets = new Set<string>();

  private readonly neutral = emptyInput();
  private previousAirborne = false;
  private jumpHeight = 0;
  private lastX = 0;
  private lastZ = 0;
  private zoneCooldowns = new Map<string, number>();
  private activeGapZoneId: string | null = null;
  private manualHeldSec = 0;
  private manualChainCounted = false;

  constructor(readonly world: World) {
    this.player = createRiderState(0, getSavedRiderName(), 0xe97b45);
    this.summitBestSec = this.loadSummitBest();
    this.loadSecrets();
    this.placeAtLandmark('summit');
  }

  private loadSecrets(): void {
    try {
      const raw = localStorage.getItem(SECRETS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === 'string' && id) this.discoveredSecrets.add(id);
        }
      }
    } catch {
      // Ignore storage denial or corrupt payloads.
    }
  }

  private saveSecrets(): void {
    try {
      localStorage.setItem(SECRETS_KEY, JSON.stringify(Array.from(this.discoveredSecrets)));
    } catch {
      // Ignore storage denial.
    }
  }

  getSecretsStatus(): SecretsStatus {
    const eggs = this.world.easterEggs ?? [];
    const foundIds: string[] = [];
    const foundNames: string[] = [];
    for (const egg of eggs) {
      if (this.discoveredSecrets.has(egg.id)) {
        foundIds.push(egg.id);
        foundNames.push(egg.name);
      }
    }
    return { foundIds, foundNames, total: eggs.length };
  }

  private loadSummitBest(): number | null {
    try {
      const raw = localStorage.getItem(SUMMIT_PB_KEY);
      if (!raw) return null;
      const val = Number(raw);
      return Number.isFinite(val) && val > 5 && val < 3600 ? val : null;
    } catch {
      return null;
    }
  }

  private saveSummitBest(sec: number): void {
    try {
      localStorage.setItem(SUMMIT_PB_KEY, sec.toFixed(2));
    } catch {
      // Ignore storage denial.
    }
  }

  getSummitRunStatus(): SummitRunStatus {
    return {
      active: this.summitRunActive,
      finished: this.summitRunFinished,
      elapsedSec: this.summitRunSec,
      bestSec: this.summitBestSec,
      lastSplitDeltaSec: this.summitLastDeltaSec,
      checkpointIndex: this.summitCheckpoint,
      justFinished: false,
      newBest: false,
      bonusPts: 0,
    };
  }

  getTrickBagStatus(): TrickBagStatus {
    return {
      landed: Array.from(this.masteredTricks),
      total: TRACKED_TRICKS.length,
    };
  }

  start(): void {
    if (this.phase === 'paused') {
      this.togglePause();
      return;
    }
    if (this.phase === 'riding') return;
    this.phase = 'riding';
  }

  reset(): void {
    this.distance = 0;
    this.topSpeedKmh = 0;
    this.rideSeconds = 0;
    this.biggestAir = { height: 0, duration: 0 };
    this.previousAirborne = false;
    this.jumpHeight = 0;
    this.resetComboState();
    this.zoneCooldowns.clear();
    this.activeGapZoneId = null;
    this.placeAtLandmark('summit');
    this.phase = 'riding';
  }

  togglePause(): void {
    if (this.phase === 'paused') this.phase = 'riding';
    else if (this.phase === 'riding') this.phase = 'paused';
  }

  setMarker(): SessionMarker {
    const p = this.player;
    const groundY = this.world.height(p.position.x, p.position.z);
    this.marker = {
      x: p.position.x,
      y: groundY,
      z: p.position.z,
      yaw: p.yaw,
      label: p.region || 'CUSTOM DROP',
    };
    return this.marker;
  }

  warpToMarker(): boolean {
    if (!this.marker) return false;
    this.placeAtCoords(this.marker.x, this.marker.z, this.marker.yaw);
    this.phase = 'riding';
    return true;
  }

  placeAtLandmark(id: string): void {
    const lm = this.world.landmarks.find(l => l.id === id) ?? this.world.landmarks[0];
    this.placeAtCoords(lm.x, lm.z, lm.yaw);
  }

  private placeAtCoords(x: number, z: number, yaw: number): void {
    const p = this.player;
    resetPhysics(p);
    p.position.set(x, this.world.height(x, z), z);
    p.yaw = yaw;
    p.speed = 0;
    p.y = 0;
    p.vy = 0;
    p.airborne = false;
    p.airTime = 0;
    p.crash = 0;
    p.trick = '';
    p.trickRotation = 0;
    p.frontCompression = .14;
    p.rearCompression = .16;
    p.compression = .15;
    p.lean = 0;
    p.whip = 0;
    p.steerAngle = 0;
    p.roll = 0;

    const fwdX = -Math.sin(p.yaw), fwdZ = -Math.cos(p.yaw);
    const hF = this.world.height(x + fwdX * .69, z + fwdZ * .69);
    const hR = this.world.height(x - fwdX * .69, z - fwdZ * .69);
    p.pitch = THREE.MathUtils.clamp(Math.atan2(hF - hR, 1.38), -.75, .75);
    p.surface = this.world.surfaceAt(x, z);
    p.region = this.world.regionAt(x, z);

    this.lastX = x;
    this.lastZ = z;
    this.previousAirborne = false;
    this.jumpHeight = 0;
    this.activeGapZoneId = null;
    const atSummit = Math.hypot(x, z) < 48;
    this.summitRunArmed = atSummit;
    this.summitRunActive = false;
    this.summitRunFinished = false;
    this.summitRunSec = 0;
    this.summitCheckpoint = 0;
    this.summitLastDeltaSec = null;
    this.resetComboState();
    updatePhysics(p, this.neutral, this.world, 0);
  }

  private resetComboState(): void {
    this.comboCount = 0;
    this.comboMultiplier = 1;
    this.comboTimer = 0;
    this.comboPoints = 0;
    this.comboHistory.length = 0;
    this.lastLandingQuality = '';
    this.manualHeldSec = 0;
    this.manualChainCounted = false;
  }

  private pushCombo(label: string, basePoints: number, quality: LandingQuality | '' = ''): number {
    this.comboCount += 1;
    this.comboMultiplier = Math.min(5, 1 + (this.comboCount - 1) * 0.5);
    this.comboTimer = this.comboMaxTimer;
    if (quality) this.lastLandingQuality = quality;
    const bonusPoints = Math.round(basePoints * (this.comboMultiplier - 1));
    const totalAdded = basePoints + bonusPoints;
    this.comboPoints += totalAdded;
    this.comboHistory.unshift(label);
    if (this.comboHistory.length > 4) this.comboHistory.length = 4;
    if (this.comboCount > this.bestCombo) this.bestCombo = this.comboCount;
    return bonusPoints;
  }

  getComboSummary(): ComboSummary {
    return {
      count: this.comboCount,
      multiplier: this.comboMultiplier,
      timer: this.comboTimer,
      maxTimer: this.comboMaxTimer,
      points: this.comboPoints,
      history: this.comboHistory,
      lastQuality: this.lastLandingQuality,
    };
  }

  update(input: InputState, dt: number, tuning?: PhysicsTuning): FreerideUpdateResult {
    if (this.phase !== 'riding') {
      return {
        events: [],
        discoveredLandmark: null,
        discoveredEasterEgg: null,
        parkCallouts: [],
        comboBroken: false,
        comboBanked: null,
        summitMilestone: null,
        newTrickMastered: null,
      };
    }

    const events = updatePhysics(this.player, input, this.world, dt, tuning);
    this.rideSeconds += dt;
    const kmh = Math.round(Math.abs(this.player.speed) * 3.6);
    if (kmh > this.topSpeedKmh) this.topSpeedKmh = kmh;

    const dx = this.player.position.x - this.lastX;
    const dz = this.player.position.z - this.lastZ;
    this.distance += Math.hypot(dx, dz);
    this.lastX = this.player.position.x;
    this.lastZ = this.player.position.z;

    if (this.player.airborne && !this.previousAirborne) this.jumpHeight = 0;
    if (this.player.airborne) this.jumpHeight = Math.max(this.jumpHeight, this.player.y);
    if (!this.player.airborne && this.previousAirborne && this.jumpHeight > this.biggestAir.height) {
      this.biggestAir = { height: this.jumpHeight, duration: this.player.airTime };
    }

    // Decrement park feature cooldowns
    for (const [id, cd] of this.zoneCooldowns) {
      if (cd - dt <= 0) this.zoneCooldowns.delete(id);
      else this.zoneCooldowns.set(id, cd - dt);
    }

    let comboBroken = false;
    let comboBanked: { count: number; points: number } | null = null;
    const parkCallouts: ParkCallout[] = [];
    let newTrickMastered: string | null = null;

    // Process physics trick/crash events into combo system & Trick Bag mastery
    for (const e of events) {
      if (e.type === 'crash') {
        if (this.comboCount > 0) comboBroken = true;
        this.resetComboState();
        this.activeGapZoneId = null;
      } else if (e.type === 'trick' && (e.score ?? 0) > 0) {
        const rawName = (e.name ?? 'TRICK').toUpperCase();
        const base = e.score ?? 0;
        const extra = this.pushCombo(rawName, base, e.quality ?? 'GOOD');
        if (extra > 0) {
          this.player.score += extra;
          e.score = base + extra;
        }
        for (let ti = 0; ti < TRACKED_TRICKS.length; ti++) {
          const t = TRACKED_TRICKS[ti];
          const hit = t === '360 SPIN'
            ? /(?:360|540|720|900|1080|\d{4,})\s*SPIN/.test(rawName) || rawName.includes('360 SPIN')
            : rawName.includes(t);
          if (hit && !this.masteredTricks.has(t)) {
            this.masteredTricks.add(t);
            newTrickMastered = t;
            this.player.score += 150;
            e.score = (e.score ?? base) + 150;
          }
        }
      } else if (e.type === 'land' && e.quality) {
        this.lastLandingQuality = e.quality;
      }
    }

    // Dynamic Bike Park Callouts (speed pads, gaps, skinnies, wallrides)
    const px = this.player.position.x;
    const pz = this.player.position.z;
    const speedAbs = Math.abs(this.player.speed);
    const zones = this.world.parkZones;

    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      const relX = px - z.x;
      const relZ = pz - z.z;
      if (Math.abs(relX) > 22 || Math.abs(relZ) > 22) continue;

      const along = relX * z.tx + relZ * z.tz;
      const rightX = -z.tz;
      const rightZ = z.tx;
      const lat = Math.abs(relX * rightX + relZ * rightZ);
      const inside = Math.abs(along) <= z.halfL && lat <= z.halfW;

      if (
        z.kind === 'gap' || z.kind === 'sharkfin' || z.kind === 'drop' || z.kind === 'whaletail'
        || z.kind === 'stepup' || z.kind === 'stepdown'
      ) {
        if (inside && this.player.airborne && this.player.y > 0.45) {
          this.activeGapZoneId = z.id;
        }
        if (this.activeGapZoneId === z.id && !this.player.airborne && this.previousAirborne && this.player.crash === 0) {
          if (!this.zoneCooldowns.has(z.id)) {
            this.zoneCooldowns.set(z.id, 6.0);
            this.parkClearsCount += 1;
            const extra = this.pushCombo(z.name, z.points, 'CLEAN');
            const totalPts = z.points + extra;
            this.player.score += totalPts;
            this.player.boost = Math.min(1, this.player.boost + 0.25);
            parkCallouts.push({ kind: z.kind, name: z.name, points: totalPts });
          }
          this.activeGapZoneId = null;
        }
      } else if (inside && !this.zoneCooldowns.has(z.id) && this.player.crash === 0) {
        if (z.kind === 'speedpad' && !this.player.airborne && speedAbs > 3.0) {
          this.zoneCooldowns.set(z.id, 4.5);
          applySpeedBoost(this.player, 5.6, 0.34);
          this.parkClearsCount += 1;
          const extra = this.pushCombo('SPEED BOOST', z.points);
          const totalPts = z.points + extra;
          this.player.score += totalPts;
          parkCallouts.push({ kind: 'speedpad', name: z.name, points: totalPts });
        } else if ((z.kind === 'skinny' || z.kind === 'skybridge' || z.kind === 'aframe') && !this.player.airborne && this.player.surface === 'wood' && speedAbs > 3.5) {
          this.zoneCooldowns.set(z.id, 6.5);
          this.parkClearsCount += 1;
          const label = z.kind === 'skybridge' ? 'SKY-BRIDGE' : z.kind === 'aframe' ? 'A-FRAME' : 'SKINNY';
          const extra = this.pushCombo(label, z.points, 'CLEAN');
          const totalPts = z.points + extra;
          this.player.score += totalPts;
          parkCallouts.push({ kind: z.kind, name: z.name, points: totalPts });
        } else if ((z.kind === 'rockgarden' || z.kind === 'rockslab') && speedAbs > 4.5 && (this.player.surface === 'rock' || this.player.airborne)) {
          this.zoneCooldowns.set(z.id, 6.5);
          this.parkClearsCount += 1;
          const label = z.kind === 'rockslab' ? 'ROCK SLAB' : 'ROCK GARDEN';
          const extra = this.pushCombo(label, z.points, 'CLEAN');
          const totalPts = z.points + extra;
          this.player.score += totalPts;
          parkCallouts.push({ kind: z.kind, name: z.name, points: totalPts });
        } else if ((z.kind === 'chute' || z.kind === 'offcamber') && !this.player.airborne && speedAbs > 5.0) {
          this.zoneCooldowns.set(z.id, 6.5);
          this.parkClearsCount += 1;
          const label = z.kind === 'chute' ? 'DIRT CHUTE' : 'OFF-CAMBER';
          const extra = this.pushCombo(label, z.points, 'CLEAN');
          const totalPts = z.points + extra;
          this.player.score += totalPts;
          parkCallouts.push({ kind: z.kind, name: z.name, points: totalPts });
        } else if (z.kind === 'wallride' && speedAbs > 6.0 && (Math.abs(this.player.roll) > 0.25 || this.player.surface === 'wood')) {
          this.zoneCooldowns.set(z.id, 6.5);
          this.parkClearsCount += 1;
          const extra = this.pushCombo('WALLRIDE', z.points, 'CLEAN');
          const totalPts = z.points + extra;
          this.player.score += totalPts;
          parkCallouts.push({ kind: 'wallride', name: z.name, points: totalPts });
        }
      }
    }

    // Manual chain extender: holding Manual while rolling keeps combo alive
    if (!this.player.airborne && input.manual && speedAbs > 4.0 && this.player.crash === 0) {
      this.manualHeldSec += dt;
      if (this.comboCount > 0) {
        this.comboTimer = Math.max(this.comboTimer, 2.0);
        if (this.manualHeldSec > 1.1 && !this.manualChainCounted) {
          this.manualChainCounted = true;
          const extra = this.pushCombo('MANUAL CHAIN', 60);
          this.player.score += 60 + extra;
        }
      }
    } else {
      this.manualHeldSec = 0;
      this.manualChainCounted = false;
    }

    // Decay combo timer while grounded (freezes in air)
    if (this.comboCount > 0 && !this.player.airborne && !input.manual) {
      this.comboTimer -= dt;
      if (this.comboTimer <= 0) {
        if (this.comboCount >= 2) {
          comboBanked = { count: this.comboCount, points: this.comboPoints };
        }
        this.resetComboState();
      }
    }

    this.previousAirborne = this.player.airborne;

    // Summit-to-Valley Timed Run Splits (Summit z=0 -> Sector 1 z=-600 -> Sector 2 z=-1200 -> Valley Finish z=-1690)
    let summitMilestone: FreerideUpdateResult['summitMilestone'] = null;
    if (this.summitRunArmed && !this.summitRunActive && !this.summitRunFinished && pz < -35) {
      this.summitRunActive = true;
      this.summitRunSec = 0;
    }
    if (this.summitRunActive && !this.summitRunFinished) {
      this.summitRunSec += dt;
      if (this.summitCheckpoint === 0 && pz <= -600) {
        this.summitCheckpoint = 1;
        const expected = this.summitBestSec !== null ? this.summitBestSec * 0.35 : null;
        this.summitLastDeltaSec = expected !== null ? this.summitRunSec - expected : null;
        summitMilestone = {
          kind: 'split',
          label: 'SECTOR 1 SPLIT',
          elapsedSec: this.summitRunSec,
          deltaSec: this.summitLastDeltaSec,
          bonusPts: 0,
          newBest: false,
        };
      } else if (this.summitCheckpoint === 1 && pz <= -1200) {
        this.summitCheckpoint = 2;
        const expected = this.summitBestSec !== null ? this.summitBestSec * 0.70 : null;
        this.summitLastDeltaSec = expected !== null ? this.summitRunSec - expected : null;
        summitMilestone = {
          kind: 'split',
          label: 'SECTOR 2 SPLIT',
          elapsedSec: this.summitRunSec,
          deltaSec: this.summitLastDeltaSec,
          bonusPts: 0,
          newBest: false,
        };
      } else if (pz <= -1690) {
        this.summitCheckpoint = 3;
        this.summitRunActive = false;
        this.summitRunFinished = true;
        const prevBest = this.summitBestSec;
        const newBest = prevBest === null || this.summitRunSec < prevBest;
        const deltaSec = prevBest !== null ? this.summitRunSec - prevBest : null;
        this.summitLastDeltaSec = deltaSec;
        if (newBest) {
          this.summitBestSec = this.summitRunSec;
          this.saveSummitBest(this.summitRunSec);
        }
        const bonusPts = newBest ? 450 : 250;
        this.player.score += bonusPts;
        summitMilestone = {
          kind: 'finish',
          label: 'VALLEY FINISH',
          elapsedSec: this.summitRunSec,
          deltaSec,
          bonusPts,
          newBest,
        };
      }
    }

    let discoveredLandmark: Landmark | null = null;
    for (const lm of this.world.landmarks) {
      if (!this.discovered.has(lm.id) && Math.hypot(px - lm.x, pz - lm.z) < 42) {
        this.discovered.add(lm.id);
        discoveredLandmark = lm;
      }
    }

    let discoveredEasterEgg: EasterEgg | null = null;
    const eggs = this.world.easterEggs ?? [];
    for (const egg of eggs) {
      if (!this.discoveredSecrets.has(egg.id) && Math.hypot(px - egg.x, pz - egg.z) <= egg.radius) {
        this.discoveredSecrets.add(egg.id);
        this.saveSecrets();
        this.player.score += 500;
        applySpeedBoost(this.player, 6.5, 1.0);
        discoveredEasterEgg = egg;
        break;
      }
    }

    return {
      events,
      discoveredLandmark,
      discoveredEasterEgg,
      parkCallouts,
      comboBroken,
      comboBanked,
      summitMilestone,
      newTrickMastered,
    };
  }
}
