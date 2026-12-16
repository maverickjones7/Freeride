import { createRiderState } from './physics';
import type { RiderState, SurfaceType } from './types';

export interface ReplayFrame {
  x: number;
  y: number;
  z: number;
  relY: number;
  yaw: number;
  pitch: number;
  roll: number;
  lean: number;
  whip: number;
  steerAngle: number;
  frontCompression: number;
  rearCompression: number;
  compression: number;
  cadence: number;
  crash: number;
  speed: number;
  airborne: boolean;
  trick: string;
  trickRotation: number;
  surface: SurfaceType;
}

const RING_CAP = 270;

function makeBlankFrame(): ReplayFrame {
  return {
    x: 0, y: 0, z: 0, relY: 0, yaw: 0, pitch: 0, roll: 0,
    lean: 0, whip: 0, steerAngle: 0,
    frontCompression: 0.14, rearCompression: 0.16, compression: 0.15,
    cadence: 0, crash: 0, speed: 0, airborne: false,
    trick: '', trickRotation: 0, surface: 'dirt',
  };
}

function copyFromRider(src: RiderState, dst: ReplayFrame): void {
  dst.x = src.position.x;
  dst.y = src.position.y;
  dst.z = src.position.z;
  dst.relY = src.y;
  dst.yaw = src.yaw;
  dst.pitch = src.pitch;
  dst.roll = src.roll;
  dst.lean = src.lean;
  dst.whip = src.whip;
  dst.steerAngle = src.steerAngle;
  dst.frontCompression = src.frontCompression;
  dst.rearCompression = src.rearCompression;
  dst.compression = src.compression;
  dst.cadence = src.cadence;
  dst.crash = src.crash;
  dst.speed = src.speed;
  dst.airborne = src.airborne;
  dst.trick = src.trick;
  dst.trickRotation = src.trickRotation;
  dst.surface = src.surface;
}

function copyFrame(src: ReplayFrame, dst: ReplayFrame): void {
  dst.x = src.x;
  dst.y = src.y;
  dst.z = src.z;
  dst.relY = src.relY;
  dst.yaw = src.yaw;
  dst.pitch = src.pitch;
  dst.roll = src.roll;
  dst.lean = src.lean;
  dst.whip = src.whip;
  dst.steerAngle = src.steerAngle;
  dst.frontCompression = src.frontCompression;
  dst.rearCompression = src.rearCompression;
  dst.compression = src.compression;
  dst.cadence = src.cadence;
  dst.crash = src.crash;
  dst.speed = src.speed;
  dst.airborne = src.airborne;
  dst.trick = src.trick;
  dst.trickRotation = src.trickRotation;
  dst.surface = src.surface;
}

export class HighlightRecorder {
  private readonly ring: ReplayFrame[] = Array.from({ length: RING_CAP }, makeBlankFrame);
  private readonly clip: ReplayFrame[] = Array.from({ length: RING_CAP }, makeBlankFrame);
  private ringHead = 0;
  private ringCount = 0;
  private clipLength = 0;
  private clipTitle = '';
  private clipKind: 'AIR' | 'WIPEOUT' | '' = '';
  private pendingCaptureFrames = 0;
  private pendingTitle = '';
  private pendingKind: 'AIR' | 'WIPEOUT' = 'AIR';

  readonly playbackRider: RiderState = createRiderState(0, 'REPLAY', 0xe97b45);

  resetRing(): void {
    this.ringHead = 0;
    this.ringCount = 0;
    this.pendingCaptureFrames = 0;
  }

  record(player: RiderState): void {
    copyFromRider(player, this.ring[this.ringHead]);
    this.ringHead = (this.ringHead + 1) % RING_CAP;
    if (this.ringCount < RING_CAP) this.ringCount++;

    if (this.pendingCaptureFrames > 0) {
      this.pendingCaptureFrames--;
      if (this.pendingCaptureFrames === 0) {
        this.snapshotClip(this.pendingKind, this.pendingTitle);
      }
    }
  }

  scheduleCapture(kind: 'AIR' | 'WIPEOUT', title: string, delayFrames = 28): void {
    this.pendingKind = kind;
    this.pendingTitle = title;
    this.pendingCaptureFrames = Math.max(1, delayFrames);
  }

  private snapshotClip(kind: 'AIR' | 'WIPEOUT', title: string): void {
    const count = Math.min(this.ringCount, 240);
    if (count < 24) return;
    const start = (this.ringHead - count + RING_CAP) % RING_CAP;
    for (let i = 0; i < count; i++) {
      copyFrame(this.ring[(start + i) % RING_CAP], this.clip[i]);
    }
    this.clipLength = count;
    this.clipKind = kind;
    this.clipTitle = title;
  }

  hasClip(): boolean {
    return this.clipLength >= 24;
  }

  getClipInfo(): { available: boolean; length: number; title: string; kind: string } {
    return {
      available: this.hasClip(),
      length: this.clipLength,
      title: this.clipTitle,
      kind: this.clipKind,
    };
  }

  sampleIntoPlaybackRider(floatIndex: number): void {
    if (this.clipLength === 0) return;
    const clamped = Math.max(0, Math.min(this.clipLength - 1, floatIndex));
    const idx = Math.floor(clamped);
    const nextIdx = Math.min(this.clipLength - 1, idx + 1);
    const t = clamped - idx;
    const a = this.clip[idx];
    const b = this.clip[nextIdx];
    const r = this.playbackRider;

    r.position.set(
      a.x + (b.x - a.x) * t,
      a.y + (b.y - a.y) * t,
      a.z + (b.z - a.z) * t,
    );
    r.y = a.relY + (b.relY - a.relY) * t;
    const dyaw = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw));
    r.yaw = a.yaw + dyaw * t;
    r.pitch = a.pitch + (b.pitch - a.pitch) * t;
    r.roll = a.roll + (b.roll - a.roll) * t;
    r.lean = a.lean + (b.lean - a.lean) * t;
    r.whip = a.whip + (b.whip - a.whip) * t;
    r.steerAngle = a.steerAngle + (b.steerAngle - a.steerAngle) * t;
    r.frontCompression = a.frontCompression + (b.frontCompression - a.frontCompression) * t;
    r.rearCompression = a.rearCompression + (b.rearCompression - a.rearCompression) * t;
    r.compression = a.compression + (b.compression - a.compression) * t;
    r.cadence = a.cadence + (b.cadence - a.cadence) * t;
    r.crash = a.crash + (b.crash - a.crash) * t;
    r.speed = a.speed + (b.speed - a.speed) * t;
    r.airborne = a.airborne;
    r.trick = a.trick;
    r.trickRotation = a.trickRotation + (b.trickRotation - a.trickRotation) * t;
    r.surface = a.surface;
  }
}
