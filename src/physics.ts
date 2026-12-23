import * as THREE from 'three';
import type { InputState, LandingQuality, PhysicsEvent, PhysicsTuning, RiderState, World, WorldCollider } from './types';

const DEFAULT_TUNING: PhysicsTuning = {
  speedMul: 1,
  pedalMul: 1,
  hopMul: 1,
  airSpinMul: 1,
  springMul: 1,
  dampMul: 1,
  gripMul: 1,
  rollDragMul: 1,
};

interface Dynamics {
  initialized: boolean;
  worldY: number;
  prevCenterY: number;
  prevHFront: number;
  prevHRear: number;
  groundVy: number;
  lateralVelocity: number;
  yawRate: number;
  preload: number;
  wasCrouching: boolean;
  cooldown: number;
  styleTrickId: number;
  styleTrickTime: number;
  completedStyles: number[];
  frontVel: number;
  rearVel: number;
  recoveryTime: number;
  crashDirection: number;
  pitchRate: number;
  whip: number;
  whipVel: number;
  maxWhip: number;
  airPitchAccum: number;
  airYawAccum: number;
  airVx: number;
  airVz: number;
}

const dynamics = new WeakMap<RiderState, Dynamics>();
const trickNames = [
  '',
  'TABLETOP',
  'X-UP',
  'SUPERMAN',
  'TAILWHIP',
  '360 SPIN',
  'BACKFLIP',
  'FRONTFLIP',
  'BARSPIN',
  'NO HANDER',
  'NAC-NAC',
];
const trickScores = [0, 180, 150, 300, 350, 400, 500, 550, 260, 280, 320];
const trickDurations = [0, .85, .70, 1.00, .95, .95, .90, .88, .62, .80, .88];
const grip: Record<string, number> = { rock: .82, dirt: 1.0, wood: .95, grass: .72, scree: .64, asphalt: 1.15 };
const rollingDrag: Record<string, number> = { rock: .85, dirt: .60, wood: .50, grass: 1.15, scree: 1.25, asphalt: .28 };
const TAU = Math.PI * 2;
const MAX_SPEED_MS = 100 / 3.6;
const clamp = THREE.MathUtils.clamp;
const damp = THREE.MathUtils.damp;
const colliderScratch: WorldCollider[] = [];

function formatFlipLabel(flips: number, isBackflip: boolean): string {
  const base = isBackflip ? 'BACKFLIP' : 'FRONTFLIP';
  if (flips <= 1) return base;
  if (flips === 2) return `DOUBLE ${base}`;
  if (flips === 3) return `TRIPLE ${base}`;
  if (flips === 4) return `QUAD ${base}`;
  return `${flips}X ${base}`;
}

function formatSpinLabel(spins180: number): string {
  if (spins180 <= 1) return '180';
  return `${spins180 * 180} SPIN`;
}

function isStyleTrick(id: number): boolean {
  return id === 1 || id === 2 || id === 3 || id === 4 || id === 8 || id === 9 || id === 10;
}

function spatialBump(x: number, z: number, scale: number): number {
  return Math.sin(x * scale + Math.cos(z * scale * 1.17) * 1.6)
    * Math.cos(z * scale * .93 - Math.sin(x * scale * .71) * 1.4);
}

function memory(state: RiderState): Dynamics {
  let value = dynamics.get(state);
  if (!value) {
    value = {
      initialized: false, worldY: 0, prevCenterY: 0, prevHFront: 0, prevHRear: 0, groundVy: 0,
      lateralVelocity: 0, yawRate: 0, preload: 0, wasCrouching: false, cooldown: 0,
      styleTrickId: 0, styleTrickTime: 0, completedStyles: [], frontVel: 0, rearVel: 0,
      recoveryTime: 0, crashDirection: 1,
      pitchRate: 0, whip: 0, whipVel: 0, maxWhip: 0,
      airPitchAccum: 0, airYawAccum: 0, airVx: 0, airVz: 0,
    };
    dynamics.set(state, value);
  }
  return value;
}

export function resetPhysics(state: RiderState): void {
  dynamics.delete(state);
}

export function createRiderState(id: number, name: string, color: number): RiderState {
  return {
    id, name, color, s: 0, lateral: 0, speed: 0, y: 0, vy: 0,
    airborne: false, airTime: 0, pitch: 0, roll: 0, yaw: 0, lean: 0, whip: 0, steerAngle: 0,
    compression: .12, frontCompression: .12, rearCompression: .12, cadence: 0,
    crash: 0, boost: .55, score: 0, trick: '', trickRotation: 0,
    surface: 'dirt', region: 'SUMMIT PEAK',
    position: new THREE.Vector3(), velocity: new THREE.Vector3(),
  };
}

export function applySpeedBoost(state: RiderState, deltaSpeed: number, boostFill = 0.3): void {
  const m = dynamics.get(state);
  const maxSpd = MAX_SPEED_MS;
  state.speed = clamp(state.speed + deltaSpeed, -3.5, maxSpd);
  state.boost = clamp(state.boost + boostFill, 0, 1);
  if (m && state.airborne) {
    const fwdX = -Math.sin(state.yaw);
    const fwdZ = -Math.cos(state.yaw);
    m.airVx += fwdX * deltaSpeed;
    m.airVz += fwdZ * deltaSpeed;
    const airHoriz = Math.hypot(m.airVx, m.airVz);
    if (airHoriz > maxSpd) {
      m.airVx *= maxSpd / airHoriz;
      m.airVz *= maxSpd / airHoriz;
    }
  }
}

export function updatePhysics(
  state: RiderState,
  input: InputState,
  world: World,
  dt: number,
  tuning: PhysicsTuning = DEFAULT_TUNING,
): PhysicsEvent[] {
  const events: PhysicsEvent[] = [];
  dt = clamp(dt, 0, 1 / 30);
  const m = memory(state);
  const maxSpeed = MAX_SPEED_MS * tuning.speedMul;

  const x0 = state.position.x;
  const z0 = state.position.z;
  const fwdX0 = -Math.sin(state.yaw);
  const fwdZ0 = -Math.cos(state.yaw);
  const groundBefore = world.height(x0, z0);

  if (!m.initialized) {
    m.initialized = true;
    m.worldY = groundBefore + state.y;
    m.prevCenterY = groundBefore;
    m.prevHFront = world.height(x0 + fwdX0 * .69, z0 + fwdZ0 * .69);
    m.prevHRear = world.height(x0 - fwdX0 * .69, z0 - fwdZ0 * .69);
    m.groundVy = 0;
    m.lateralVelocity = 0;
    m.yawRate = 0;
    m.cooldown = .2;
    state.position.y = m.worldY;
  }

  if (dt === 0) return events;
  m.cooldown = Math.max(0, m.cooldown - dt);

  // Crash tumbling & in-place recovery anywhere in the open world
  if (state.crash > 0) {
    state.crash = Math.max(0, state.crash - dt);
    m.recoveryTime += dt;
    state.speed = damp(state.speed, 0, 4.0, dt);
    const nx = clamp(state.position.x + fwdX0 * state.speed * dt * .45, world.bounds.minX, world.bounds.maxX);
    const nz = clamp(state.position.z + fwdZ0 * state.speed * dt * .45, world.bounds.minZ, world.bounds.maxZ);
    const gy = world.height(nx, nz);
    state.position.set(nx, gy + Math.abs(Math.sin(m.recoveryTime * 9)) * .55 * Math.exp(-m.recoveryTime * 2), nz);
    state.roll += m.crashDirection * state.crash * dt * 6.5;
    state.pitch += dt * state.crash * 2.5;
    state.frontCompression = .88;
    state.rearCompression = .82;
    state.compression = .85;
    state.velocity.set(fwdX0 * state.speed, 0, fwdZ0 * state.speed);
    if (state.crash === 0) {
      state.airborne = false;
      state.y = 0; state.vy = 0;
      state.speed = 4;
      state.roll = 0;
      state.whip = 0;
      state.trick = ''; state.trickRotation = 0;
      m.whip = 0; m.whipVel = 0; m.pitchRate = 0;
      m.worldY = gy;
      m.prevCenterY = gy;
      m.cooldown = .6;
    }
    return events;
  }

  const surface = world.surfaceAt(x0, z0);
  state.surface = surface;
  state.region = world.regionAt(x0, z0);
  const surfaceGrip = (grip[surface] ?? .85) * tuning.gripMul;
  const rolling = (rollingDrag[surface] ?? .75) * tuning.rollDragMul;

  const boosting = input.boost && state.boost > .005;
  if (boosting) state.boost = Math.max(0, state.boost - dt * .16);
  else state.boost = Math.min(1, state.boost + dt * .028);

  // Local slope under current heading (3-point smoothed span prevents micro-crease speed snaps)
  const hF0 = world.height(x0 + fwdX0 * 1.15, z0 + fwdZ0 * 1.15);
  const hR0 = world.height(x0 - fwdX0 * 1.15, z0 - fwdZ0 * 1.15);
  const slope0 = clamp((hF0 - hR0) / 2.30, -.78, .78);

  // Longitudinal speed integration (supports climbing hills, downhill bombing, and reverse push-back)
  const downhillPull = -slope0 * 16.5 * tuning.speedMul;
  const pedalTorque = (input.pedal ? (state.speed < 8 ? 10.5 : 6.8) : (state.speed > 0.5 ? .4 : 0)) * tuning.pedalMul;
  let acceleration = downhillPull + pedalTorque + (boosting ? 13 : 0) - rolling - state.speed * Math.abs(state.speed) * .0046;

  if (input.brake) {
    if (state.speed > .35) {
      acceleration -= 19 + state.speed * .22;
    } else {
      // Gentle walk/push backwards when stopped and holding S
      acceleration = -7.5;
    }
  }
  if (state.airborne) {
    acceleration = (boosting ? 2.2 : 0) - state.speed * .016;
  }

  state.speed = clamp(state.speed + acceleration * dt, -3.5, maxSpeed);

  // Open-world 360-degree steering & carving physics (plus full air turn/whip separation)
  const steer = clamp(input.steer, -1, 1);
  const requestedTrick = clamp(Math.floor(input.trick), 0, 10);
  const spinTrickHeld = state.airborne && requestedTrick === 5;
  const absSpeed = Math.abs(state.speed);
  const slideFactor = input.brake && absSpeed > 10 ? .72 : 1.0;
  const pureWhipHeld = state.airborne && (input.crouch || input.manual) && steer !== 0 && !m.styleTrickId && !spinTrickHeld;
  // In air: A/D or 5 spins continuously; Space+A/D holds heading while whipping sideways
  const maxYawRate = state.airborne
    ? (spinTrickHeld ? 6.8 * tuning.airSpinMul : pureWhipHeld ? .55 : 5.2 * tuning.airSpinMul)
    : absSpeed < 2.5
      ? 1.65
      : clamp(2.15 - absSpeed * .028, .85, 2.05) * (state.speed < 0 ? -1 : 1);
  const targetYawRate = state.airborne
    ? (spinTrickHeld ? (steer !== 0 ? -steer : -1) * maxYawRate : -steer * maxYawRate)
    : -steer * maxYawRate * (0.7 + 0.3 * clamp(surfaceGrip, 0.4, 1.3));
  m.yawRate = damp(m.yawRate, targetYawRate, state.airborne ? (spinTrickHeld ? 14 : 7.5) : 8.5 * clamp(surfaceGrip, 0.5, 1.3) * slideFactor, dt);
  state.yaw += m.yawRate * dt;

  // Lateral drift slip on loose scree/grass or brake slides
  const slipRatio = state.airborne ? 0 : (1.15 - surfaceGrip) * .6 + (input.brake && absSpeed > 11 ? .45 : 0);
  const targetSlip = steer * absSpeed * .14 * slipRatio;
  m.lateralVelocity = damp(m.lateralVelocity, targetSlip, 6.5, dt);

  const fwdX = -Math.sin(state.yaw);
  const fwdZ = -Math.cos(state.yaw);
  const rightX = Math.cos(state.yaw);
  const rightZ = -Math.sin(state.yaw);

  let nx: number;
  let nz: number;
  if (state.airborne) {
    // Preserve launch projectile trajectory in mid-air while allowing subtle directional nudge
    const airSpeed = Math.hypot(m.airVx, m.airVz);
    if (airSpeed > .5) {
      const flightRightX = -m.airVz / airSpeed;
      const flightRightZ = m.airVx / airSpeed;
      m.airVx += flightRightX * steer * 3.8 * dt;
      m.airVz += flightRightZ * steer * 3.8 * dt;
    }
    const airDrag = Math.max(0, 1 - .016 * dt);
    m.airVx *= airDrag;
    m.airVz *= airDrag;
    const clampedAirSpeed = Math.hypot(m.airVx, m.airVz);
    if (clampedAirSpeed > maxSpeed) {
      const airScale = maxSpeed / clampedAirSpeed;
      m.airVx *= airScale;
      m.airVz *= airScale;
    }
    nx = x0 + m.airVx * dt;
    nz = z0 + m.airVz * dt;
  } else {
    nx = x0 + (fwdX * state.speed + rightX * m.lateralVelocity) * dt;
    nz = z0 + (fwdZ * state.speed + rightZ * m.lateralVelocity) * dt;
  }

  // Soft natural mountain boundary push-back
  const pad = 25;
  if (nx < world.bounds.minX + pad) { nx = world.bounds.minX + pad; state.speed *= .92; m.airVx = Math.max(0, m.airVx); }
  if (nx > world.bounds.maxX - pad) { nx = world.bounds.maxX - pad; state.speed *= .92; m.airVx = Math.min(0, m.airVx); }
  if (nz < world.bounds.minZ + pad) { nz = world.bounds.minZ + pad; state.speed *= .92; m.airVz = Math.max(0, m.airVz); }
  if (nz > world.bounds.maxZ - pad) { nz = world.bounds.maxZ - pad; state.speed *= .92; m.airVz = Math.min(0, m.airVz); }

  // World-space tree trunk, boulder, wallride-back & structure collision detection (push-out always active)
  {
    const nearby = world.queryColliders(nx, nz, 2.8, colliderScratch);
    for (let i = 0; i < nearby.length; i++) {
      const c = nearby[i];
      const maxHitY = c.kind === 'tree' ? 9.5 : Math.max(1.85, c.radius * 1.35);
      if (state.y >= maxHitY) continue;
      const dx = nx - c.x;
      const dz = nz - c.z;
      const dist = Math.hypot(dx, dz);
      const minR = c.radius + .42;
      if (dist < minR && dist > 1e-4) {
        const pushX = dx / dist;
        const pushZ = dz / dist;
        nx = c.x + pushX * minR;
        nz = c.z + pushZ * minR;

        // Impact strength against obstacle normal (damage/bounce gated by cooldown; push-out never bypassed)
        if (m.cooldown === 0) {
          const approach = -(fwdX * pushX + fwdZ * pushZ) * absSpeed;
          if (approach > 3) {
            const force = Math.min(28, approach * .9);
            state.speed *= approach > 16 ? .52 : .72;
            m.frontVel += Math.min(11, force * .65);
            state.frontCompression = Math.min(.95, state.frontCompression + force * .035);
            m.cooldown = .42;
            events.push({ type: 'collide', force });
            if (approach > 27) {
              state.crash = 1.35;
              m.recoveryTime = 0;
              m.crashDirection = steer || (pushX * fwdZ - pushZ * fwdX >= 0 ? 1 : -1);
              events.push({ type: 'crash', force });
            }
          }
        }
      }
    }
  }

  // Dual-wheel terrain sampling at new position
  const ground = world.height(nx, nz);
  const hFront = world.height(nx + fwdX * .69, nz + fwdZ * .69);
  const hRear = world.height(nx - fwdX * .69, nz - fwdZ * .69);
  const hLeft = world.height(nx - rightX * .45, nz - rightZ * .45);
  const hRight = world.height(nx + rightX * .45, nz + rightZ * .45);
  const wheelPitch = clamp(Math.atan2(hFront - hRear, 1.38), -.85, .85);
  const slope = (hFront - hRear) / 1.38;
  const camber = clamp(Math.atan2(hRight - hLeft, .90), -.85, .85);
  const bankSlope = clamp((hRight - hLeft) / .90, -1.15, 1.15);

  // Instantaneous ground vertical velocity for natural crest/kicker launches
  const instantGroundVy = clamp((ground - m.prevCenterY) / dt, -14, 18);
  m.groundVy = damp(m.groundVy, instantGroundVy, 18, dt);

  // Crouch preload & bunny-hop launch
  const release = m.wasCrouching && !input.crouch;
  if (input.crouch && !state.airborne) m.preload = Math.min(1, m.preload + dt * 2.5);

  // Natural crest / kicker launch when terrain drops faster than gravity can follow,
  // plus genuine freefall off any sudden drop/ledge even at low speeds or during landing cooldown.
  const gravityDrop = m.worldY + m.groundVy * dt - .5 * 18.5 * dt * dt;
  const naturalCrestLaunch = !state.airborne && absSpeed > 9.5 && m.cooldown === 0 && (gravityDrop - ground) > .065;
  const ledgeFreefall = !state.airborne && !naturalCrestLaunch && (m.worldY - ground > .18 || ((gravityDrop - ground) > .14 && absSpeed > 1.2));
  const manualHop = !state.airborne && m.cooldown === 0 && (input.hop || release);

  if (naturalCrestLaunch || ledgeFreefall || manualHop) {
    const hopBoost = manualHop
      ? (4.3 + m.preload * 4.4) * tuning.hopMul
      : naturalCrestLaunch
        ? .9 * tuning.hopMul
        : 0;
    state.airborne = true;
    state.airTime = 0;
    state.vy = (ledgeFreefall ? Math.min(m.groundVy, 0) : m.groundVy) + hopBoost;
    m.worldY = Math.max(m.worldY, ground) + (ledgeFreefall ? 0 : .05);
    state.y = Math.max(.02, m.worldY - ground);
    m.cooldown = Math.max(m.cooldown, ledgeFreefall ? .22 : .38);
    m.preload = 0;
    m.styleTrickId = 0;
    m.styleTrickTime = 0;
    m.completedStyles.length = 0;
    m.airVx = fwdX * state.speed + rightX * m.lateralVelocity;
    m.airVz = fwdZ * state.speed + rightZ * m.lateralVelocity;
    const launchHoriz = Math.hypot(m.airVx, m.airVz);
    if (launchHoriz > maxSpeed) {
      const launchScale = maxSpeed / launchHoriz;
      m.airVx *= launchScale;
      m.airVz *= launchScale;
    }
    m.airPitchAccum = 0;
    m.airYawAccum = 0;
    m.pitchRate = 0;
    m.whip = 0;
    m.whipVel = 0;
    m.maxWhip = 0;
    // Unload both suspension springs violently into extension on takeoff
    m.frontVel = ledgeFreefall ? -2.2 : -5.5;
    m.rearVel = ledgeFreefall ? -2.5 : -6.0;
    if (!ledgeFreefall) events.push({ type: 'jump', force: Math.max(4, state.vy) });
  }
  if (!input.crouch) m.preload = Math.max(0, m.preload - dt * 5);
  m.wasCrouching = input.crouch;

  // Dual-wheel suspension target compression (0 = full extension, 1 = bottomed out)
  let frontTarget = input.crouch ? .56 + m.preload * .28 : .14;
  let rearTarget = input.crouch ? .66 + m.preload * .30 : .16;

  if (state.airborne) {
    state.airTime += dt;
    state.vy -= 18.5 * dt;
    m.worldY += state.vy * dt;
    state.y = m.worldY - ground;
    // Forks and shock fully extend in mid-air
    frontTarget = .01;
    rearTarget = .01;

    // Style tricks (1-4, 8-10) run independently so flips/spins always stack with them
    if (isStyleTrick(requestedTrick) && !m.styleTrickId && state.airTime > .04) {
      m.styleTrickId = requestedTrick;
      m.styleTrickTime = 0;
    }
    let stylePose = 0;
    if (m.styleTrickId) {
      m.styleTrickTime += dt;
      const dur = trickDurations[m.styleTrickId];
      const progress = clamp(m.styleTrickTime / dur, 0, 1);
      const smooth = progress * progress * (3 - 2 * progress);
      state.trickRotation = smooth * TAU;
      stylePose = Math.sin(progress * Math.PI);
      if (progress >= 0.9 && !m.completedStyles.includes(m.styleTrickId)) {
        m.completedStyles.push(m.styleTrickId);
      }
      if (progress >= 1 && requestedTrick !== m.styleTrickId) {
        m.styleTrickId = 0;
        m.styleTrickTime = 0;
        state.trickRotation = 0;
      }
    } else {
      state.trickRotation = 0;
    }

    // Continuous flip control: 6/S/Down pulls backflip, 7/W/Up pushes frontflip (never capped at 1 flip)
    const pitchInput = (requestedTrick === 6 ? 1 : 0) - (requestedTrick === 7 ? 1 : 0)
      || ((input.brake ? 1 : 0) - (input.pedal ? 1 : 0));
    if (pitchInput !== 0) {
      m.pitchRate = damp(m.pitchRate, pitchInput * 7.0 * tuning.airSpinMul, 14, dt);
      const dp = m.pitchRate * dt;
      state.pitch += dp;
      m.airPitchAccum += dp;
    } else {
      m.pitchRate = damp(m.pitchRate, 0, 10, dt);
      const dp = m.pitchRate * dt;
      state.pitch += dp;
      m.airPitchAccum += dp;
      const nearDiff = Math.atan2(Math.sin(wheelPitch - state.pitch), Math.cos(wheelPitch - state.pitch));
      if (Math.abs(nearDiff) < .85 && Math.abs(m.pitchRate) < 1.1) {
        const align = nearDiff * Math.min(1, dt * 3.8);
        state.pitch += align;
        m.airPitchAccum += align;
      }
    }

    // Air whip & roll (A/D whips + turns; Space/C + A/D holds a huge moto whip)
    const whipTarget = m.styleTrickId === 1 ? 0 : pureWhipHeld ? -steer * 1.32 : -steer * .58;
    m.whipVel += ((whipTarget - m.whip) * 65 - m.whipVel * 11.5) * dt;
    m.whip = clamp(m.whip + m.whipVel * dt, -1.48, 1.48);
    state.whip = m.whip;
    m.maxWhip = Math.max(m.maxWhip, Math.abs(m.whip));
    m.airYawAccum += m.yawRate * dt;

    const targetAirRoll = (m.styleTrickId === 1 ? stylePose * 1.12 : 0) + (pureWhipHeld ? -steer * .74 : -steer * .46) - m.whip * .18;
    state.roll = damp(state.roll, targetAirRoll, 9, dt);

    // Live mid-air combo indicator (updates in real time to DOUBLE/TRIPLE/QUAD & 360/720/1080)
    const liveParts: string[] = [];
    if (Math.abs(m.airPitchAccum) > 1.4) {
      const liveFlips = Math.max(1, Math.round(Math.abs(m.airPitchAccum) / TAU));
      liveParts.push(formatFlipLabel(liveFlips, m.airPitchAccum > 0));
    }
    if (Math.abs(m.airYawAccum) > 2.25) {
      const liveSpins = Math.max(1, Math.round(Math.abs(m.airYawAccum) / Math.PI));
      liveParts.push(formatSpinLabel(liveSpins));
    } else if (spinTrickHeld || Math.abs(m.airYawAccum) > 1.7) {
      liveParts.push(spinTrickHeld ? '360 SPIN' : 'AIR TURN');
    }
    if (m.styleTrickId) {
      liveParts.push(trickNames[m.styleTrickId]);
    } else if (m.completedStyles.length > 0) {
      liveParts.push(trickNames[m.completedStyles[m.completedStyles.length - 1]]);
    }
    if (liveParts.length === 0 && Math.abs(m.whip) > .48) {
      liveParts.push(pureWhipHeld ? 'MOTO WHIP' : 'WHIP');
    }
    state.trick = liveParts.join(' ');

    if (state.y <= 0 && state.airTime > .09) {
      const airSpeed = Math.hypot(m.airVx, m.airVz);
      const velYaw = airSpeed > .5 ? Math.atan2(-m.airVx, -m.airVz) : state.yaw;
      const yawDiff = Math.atan2(Math.sin(state.yaw - velYaw), Math.cos(state.yaw - velYaw));
      const absYawDiff = Math.abs(yawDiff);

      const impact = Math.max(0, -(state.vy - slope * airSpeed * Math.cos(yawDiff)));
      const pitchDiff = Math.atan2(Math.sin(state.pitch - wheelPitch), Math.cos(state.pitch - wheelPitch));
      const angleError = Math.abs(pitchDiff);
      const didFlipAttempt = Math.abs(m.airPitchAccum) > 1.85;
      const badRotation = didFlipAttempt && angleError > 1.25;

      state.airborne = false;
      state.y = 0;
      state.vy = 0;
      m.worldY = ground;

      // Distribute landing impact between front fork and rear shock based on pitch attitude & spring rate
      const noseBias = clamp(.5 - pitchDiff * .55, .15, .88);
      const rearBias = 1 - noseBias;
      const springSoftness = 1 / Math.sqrt(tuning.springMul);
      const frontStroke = clamp((.18 + impact * .068 * noseBias) * springSoftness, .20, .98);
      const rearStroke = clamp((.18 + impact * .068 * rearBias) * springSoftness, .20, .98);
      m.frontVel = clamp(impact * 1.45 * noseBias * springSoftness, 2.2, 16);
      m.rearVel = clamp(impact * 1.45 * rearBias * springSoftness, 2.2, 16);
      state.frontCompression = Math.max(state.frontCompression, frontStroke * .72);
      state.rearCompression = Math.max(state.rearCompression, rearStroke * .72);

      const quality: LandingQuality = angleError < .42 ? 'CLEAN' : angleError < .74 ? 'GOOD' : 'SKETCHY';
      events.push({ type: 'land', force: impact, quality, airTime: state.airTime });

      if (badRotation || impact > 41) {
        state.crash = 1.4;
        m.recoveryTime = 0;
        m.crashDirection = steer || 1;
        m.styleTrickId = 0;
        m.styleTrickTime = 0;
        m.completedStyles.length = 0;
        state.whip = 0;
        m.whip = 0;
        m.whipVel = 0;
        m.pitchRate = 0;
        state.trick = 'WIPEOUT';
        events.push({ type: 'crash', force: impact });
      } else {
        const clean = quality === 'CLEAN';
        const qualMul = quality === 'CLEAN' ? 1.25 : quality === 'GOOD' ? 1.0 : 0.72;
        // Carry momentum smoothly into the rider's landed heading (allows air-turn carving onto trails)
        if (absYawDiff < 1.45) {
          state.speed = Math.min(maxSpeed, airSpeed * clamp(Math.cos(absYawDiff * .45), .68, 1) * (quality === 'SKETCHY' ? .82 : clean ? .99 : .92));
          m.lateralVelocity = -Math.sin(yawDiff) * Math.min(8, airSpeed * .3);
        } else {
          state.speed = Math.min(maxSpeed, Math.max(3.5, airSpeed * .58));
          m.lateralVelocity = -Math.sin(yawDiff) * Math.min(6, airSpeed * .25);
        }

        // Combine ALL landed components: multi-flips, spins, style tricks, and whips
        const flips = Math.abs(m.airPitchAccum) > 4.1 ? Math.max(1, Math.round(Math.abs(m.airPitchAccum) / TAU)) : 0;
        const spins180 = Math.abs(m.airYawAccum) > 2.25 ? Math.round(Math.abs(m.airYawAccum) / Math.PI) : 0;
        const whipped = m.maxWhip > .48 && spins180 === 0 && !m.completedStyles.includes(4);
        if (flips > 0 || spins180 > 0 || m.completedStyles.length > 0 || whipped) {
          const parts: string[] = [];
          if (flips > 0) parts.push(formatFlipLabel(flips, m.airPitchAccum > 0));
          if (spins180 > 0) parts.push(formatSpinLabel(spins180));
          let stylePts = 0;
          for (let si = 0; si < m.completedStyles.length; si++) {
            const sid = m.completedStyles[si];
            parts.push(trickNames[sid]);
            stylePts += trickScores[sid];
          }
          if (whipped) parts.push(m.maxWhip > .95 ? 'MEGA WHIP' : 'WHIP');
          const flipUnit = m.airPitchAccum > 0 ? 500 : 550;
          const flipPts = flips > 0 ? flips * flipUnit + ((flips * (flips - 1)) / 2) * 175 : 0;
          const spinPts = spins180 > 0 ? spins180 * 180 + Math.floor(spins180 / 2) * 40 : 0;
          const whipPts = whipped ? (m.maxWhip > .95 ? 280 : 180) : 0;
          const basePts = flipPts + spinPts + stylePts + whipPts;
          const points = Math.round(basePts * qualMul);
          state.score += points;
          state.boost = Math.min(1, state.boost + points / 1200);
          events.push({ type: 'trick', force: impact, score: points, name: parts.join(' '), quality });
        }
        state.pitch = wheelPitch;
        state.whip = 0;
        m.whip = 0;
        m.whipVel = 0;
        m.pitchRate = 0;
        state.trickRotation = 0;
        state.trick = '';
        m.styleTrickId = 0;
        m.styleTrickTime = 0;
        m.completedStyles.length = 0;
      }
      m.cooldown = .26;
    }
  } else {
    m.worldY = ground;
    state.y = 0;
    state.airTime = 0;
    state.whip = damp(state.whip, 0, 14, dt);
    m.whip = state.whip;

    // Grounded suspension loads from:
    // 1) Front/rear tire vertical bump velocities (catches rollers, step-downs, whoops, and lip transitions)
    const frontBumpVel = clamp((hFront - m.prevHFront) / dt - m.groundVy, -8, 14);
    const rearBumpVel = clamp((hRear - m.prevHRear) / dt - m.groundVy, -8, 14);
    // 2) Terrain curvature / dip G-out compression & centrifugal berm cornering G-load
    const dipLoad = clamp(((hFront + hRear) * .5 - ground) * 3.1, -.18, .56);
    const gLoad = clamp(absSpeed * Math.abs(state.lean) * .014 + Math.abs(bankSlope) * .16, 0, .34);
    // 3) Braking dive transfers load onto the front fork; pedaling/manualing shifts load onto rear shock
    const brakeDive = input.brake && absSpeed > 2.5 ? .34 : 0;
    const brakeUnloadRear = input.brake && absSpeed > 3.5 ? -.09 : 0;
    const pedalSquat = input.pedal && !input.brake && absSpeed > 1.5 ? .11 : 0;
    const manualSquat = input.manual && absSpeed > 2.5 ? .30 : 0;
    // 4) Dual-octave spatial trail chatter (roots, rock gardens, ruts hit front tire then rear tire)
    const chatterAmp = (surface === 'rock' ? .28 : surface === 'scree' ? .23 : surface === 'grass' ? .17 : surface === 'wood' ? .12 : surface === 'asphalt' ? .025 : .14)
      * clamp(absSpeed / 12, .12, 1.15);
    const frontX = nx + fwdX * .69, frontZ = nz + fwdZ * .69;
    const rearX = nx - fwdX * .69, rearZ = nz - fwdZ * .69;
    const frontChatter = (Math.abs(spatialBump(frontX, frontZ, 1.75)) * .65 + Math.abs(spatialBump(frontX, frontZ, 4.9)) * .35) * chatterAmp;
    const rearChatter = (Math.abs(spatialBump(rearX, rearZ, 1.75)) * .65 + Math.abs(spatialBump(rearX, rearZ, 4.9)) * .35) * chatterAmp;

    const travelScale = 1 / Math.pow(tuning.springMul, .65);
    frontTarget = clamp(frontTarget * travelScale + clamp(frontBumpVel * .085 + dipLoad + gLoad + brakeDive - manualSquat * .35 + frontChatter, -.12, .85) * travelScale, .02, .96);
    rearTarget = clamp(rearTarget * travelScale + clamp(rearBumpVel * .085 + dipLoad + gLoad + brakeUnloadRear + pedalSquat + manualSquat + rearChatter, -.12, .85) * travelScale, .02, .96);

    const dynamicPitch = wheelPitch + (input.manual && state.speed > 3 ? .32 : 0) - (state.frontCompression - state.rearCompression) * .12;
    state.pitch = damp(state.pitch, dynamicPitch, 12, dt);

    // Berm banking catch & carve assist: riding into a banked dirt bowl naturally leans and steers you around the corner
    if (Math.abs(bankSlope) > .14 && absSpeed > 3.5) {
      const bankStrength = clamp((Math.abs(bankSlope) - .14) / .85, 0, 1);
      m.lateralVelocity -= Math.sign(bankSlope) * bankStrength * 6.8 * dt;
      state.yaw += bankSlope * clamp(absSpeed / 20, 0, 1) * .62 * dt;
    }

    const targetRoll = -steer * Math.min(.52, absSpeed * .020) + camber * .54;
    state.roll = damp(state.roll, targetRoll, 9.5, dt);
  }

  // Independent progressive spring-damper integration for front fork & rear shock
  const frontProg = 1 + state.frontCompression * state.frontCompression * 1.15;
  const rearProg = 1 + state.rearCompression * state.rearCompression * 1.15;
  m.frontVel += ((frontTarget - state.frontCompression) * 115 * tuning.springMul * frontProg - m.frontVel * 13.5 * tuning.dampMul) * dt;
  m.rearVel += ((rearTarget - state.rearCompression) * 108 * tuning.springMul * rearProg - m.rearVel * 12.8 * tuning.dampMul) * dt;
  state.frontCompression = clamp(state.frontCompression + m.frontVel * dt, 0, 1);
  state.rearCompression = clamp(state.rearCompression + m.rearVel * dt, 0, 1);
  state.compression = (state.frontCompression + state.rearCompression) * .5;

  state.steerAngle = damp(state.steerAngle, -steer * clamp(.48 - absSpeed * .006, .16, .48), 11, dt);
  state.lean = damp(state.lean, -steer * .68, 8, dt);

  if (!state.airborne && (input.pedal || absSpeed > 1)) {
    state.cadence += dt * (input.pedal ? Math.min(13, 3.5 + absSpeed * .35) : 0);
  }

  state.position.set(nx, m.worldY, nz);
  state.velocity.set(fwdX * state.speed + rightX * m.lateralVelocity, state.airborne ? state.vy : m.groundVy, fwdZ * state.speed + rightZ * m.lateralVelocity);

  m.prevCenterY = ground;
  m.prevHFront = hFront;
  m.prevHRear = hRear;
  return events;
}
